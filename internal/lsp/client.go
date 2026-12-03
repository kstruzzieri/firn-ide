package lsp

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"sync"
	"sync/atomic"
	"time"
)

// DefaultRequestTimeout is the default timeout for LSP requests (hover, completion, definition).
const DefaultRequestTimeout = 10 * time.Second

// defaultRequestTimeout is the deadline applied when a caller passes a context
// with no deadline; overridden only in tests.
var defaultRequestTimeout = DefaultRequestTimeout

// clientCapabilities is the static capabilities blob sent during initialization.
// These don't change at runtime. Go code never reads them back — they're write-once for the server.
var clientCapabilities = json.RawMessage(`{
	"workspace": {
		"configuration": true,
		"didChangeConfiguration": {"dynamicRegistration": false}
	},
	"textDocument": {
		"synchronization": {"didSave": true},
		"completion": {
			"completionItem": {
				"snippetSupport": true,
				"documentationFormat": ["markdown", "plaintext"],
				"labelDetailsSupport": true,
				"commitCharactersSupport": true,
				"resolveSupport": {"properties": ["detail", "documentation", "labelDetails"]}
			}
		},
		"hover": {"contentFormat": ["markdown", "plaintext"]},
		"definition": {},
		"documentSymbol": {"hierarchicalDocumentSymbolSupport": true},
		"publishDiagnostics": {"versionSupport": true}
	}
}`)

// NotificationHandler is called when the server sends a notification.
type NotificationHandler func(method string, params json.RawMessage)

// ServerRequestHandler handles a server-to-client request. handled must be true
// for the handler's result/rpcErr to be sent; when false the client replies
// with the default -32601. The explicit flag is required because a nil result
// is a valid successful JSON-RPC response and cannot be distinguished from
// "not handled" by nil alone.
type ServerRequestHandler func(method string, params json.RawMessage) (result any, handled bool, rpcErr *JSONRPCError)

// ClientState represents the lifecycle state of the LSP client.
type ClientState int

const (
	ClientStateUninitialized ClientState = iota
	ClientStateInitializing
	ClientStateReady
	ClientStateShuttingDown
	ClientStateStopped
)

// Client manages a single LSP server connection.
type Client struct {
	transport Transport
	handler   NotificationHandler

	serverRequestHandler ServerRequestHandler
	srhMu                sync.RWMutex

	nextID    atomic.Int64
	pending   map[int64]chan *JSONRPCMessage
	pendingMu sync.Mutex

	capabilities ServerCapabilities
	capsMu       sync.RWMutex

	state   ClientState
	stateMu sync.RWMutex

	readDone chan struct{}
}

// NewClient creates a Client that communicates over the given transport.
// The handler is called for all server-initiated notifications (e.g., publishDiagnostics).
func NewClient(transport Transport, handler NotificationHandler) *Client {
	c := &Client{
		transport: transport,
		handler:   handler,
		pending:   make(map[int64]chan *JSONRPCMessage),
		readDone:  make(chan struct{}),
	}
	go c.readLoop()
	return c
}

// SetServerRequestHandler registers a handler for server-to-client requests
// (e.g. workspace/configuration). Set it before Initialize so the handler is
// in place before the server begins pulling configuration.
func (c *Client) SetServerRequestHandler(h ServerRequestHandler) {
	c.srhMu.Lock()
	c.serverRequestHandler = h
	c.srhMu.Unlock()
}

// Initialize sends the initialize request and the initialized notification.
// rootURI should be a file:// URI for the workspace root.
// initOptions, if non-nil, is sent as initializationOptions in the request.
func (c *Client) Initialize(ctx context.Context, rootURI string, initOptions any) error {
	c.stateMu.Lock()
	if c.state != ClientStateUninitialized {
		c.stateMu.Unlock()
		return fmt.Errorf("client already initialized (state: %d)", c.state)
	}
	c.state = ClientStateInitializing
	c.stateMu.Unlock()

	// A server that stops reading stdin mid-handshake (say, after asking for
	// workspace/configuration) can leave a write blocked while it holds the
	// codec's write lock, where ctx cannot reach it; the $/cancelRequest a
	// timed-out call sends then waits on that lock too. Bound the whole
	// handshake, initialized included, and close the transport at the
	// deadline, which fails the blocked write.
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, defaultRequestTimeout)
		defer cancel()
	}
	// Deferred after cancel so it runs first: releasing the derived context
	// must not close the transport of a handshake that finished.
	stop := context.AfterFunc(ctx, func() { _ = c.transport.Close() })
	defer stop()

	params := InitializeParams{
		ProcessID:             nil, // null per LSP spec — we manage server lifecycle ourselves
		RootURI:               rootURI,
		Capabilities:          clientCapabilities,
		InitializationOptions: initOptions,
	}

	var result InitializeResult
	if err := c.call(ctx, "initialize", params, &result); err != nil {
		c.stateMu.Lock()
		c.state = ClientStateStopped
		c.stateMu.Unlock()
		return fmt.Errorf("initialize: %w", err)
	}

	c.capsMu.Lock()
	c.capabilities = result.Capabilities
	c.capsMu.Unlock()

	// Send initialized notification
	if err := c.notify("initialized", struct{}{}); err != nil {
		c.stateMu.Lock()
		c.state = ClientStateStopped
		c.stateMu.Unlock()
		return fmt.Errorf("initialized notification: %w", err)
	}

	if !stop() {
		// The deadline fired as the handshake finished; the transport is closing.
		c.stateMu.Lock()
		c.state = ClientStateStopped
		c.stateMu.Unlock()
		return fmt.Errorf("initialize: %w", ctx.Err())
	}

	c.stateMu.Lock()
	c.state = ClientStateReady
	c.stateMu.Unlock()

	return nil
}

// Shutdown sends the shutdown request followed by exit notification.
func (c *Client) Shutdown(ctx context.Context) error {
	c.stateMu.Lock()
	if c.state != ClientStateReady {
		state := c.state
		c.stateMu.Unlock()
		if state == ClientStateStopped || state == ClientStateShuttingDown {
			return nil
		}
		return fmt.Errorf("cannot shutdown: client not ready (state: %d)", state)
	}
	c.state = ClientStateShuttingDown
	c.stateMu.Unlock()

	// A server that stops reading stdin can leave a write blocked where ctx
	// cannot reach it. Bound the shutdown with defaultRequestTimeout when the
	// caller sets no deadline, and close the transport at the deadline to fail
	// that write: closing stdin cancels the pending pipe write, and a process
	// still alive after processExitTimeout is killed. The final Close below
	// does no work twice and still returns the exit error.
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, defaultRequestTimeout)
		defer cancel()
	}
	stop := context.AfterFunc(ctx, func() { _ = c.transport.Close() })
	defer stop()

	// Send shutdown request
	if err := c.call(ctx, "shutdown", nil, nil); err != nil {
		// Even if shutdown request fails, send exit to clean up
		log.Printf("lsp: shutdown request failed: %v", err)
	}

	// Send exit notification
	_ = c.notify("exit", nil)

	c.stateMu.Lock()
	c.state = ClientStateStopped
	c.stateMu.Unlock()

	return c.transport.Close()
}

// State returns the current client lifecycle state.
func (c *Client) State() ClientState {
	c.stateMu.RLock()
	defer c.stateMu.RUnlock()
	return c.state
}

// ServerCapabilities returns the capabilities reported by the server after initialization.
func (c *Client) ServerCapabilities() ServerCapabilities {
	c.capsMu.RLock()
	defer c.capsMu.RUnlock()
	return c.capabilities
}

// DidOpen sends a textDocument/didOpen notification.
func (c *Client) DidOpen(uri, languageID string, version int, text string) error {
	return c.notify("textDocument/didOpen", DidOpenTextDocumentParams{
		TextDocument: TextDocumentItem{
			URI:        uri,
			LanguageID: languageID,
			Version:    version,
			Text:       text,
		},
	})
}

// DidChange sends a textDocument/didChange notification.
func (c *Client) DidChange(uri string, version int, changes []TextDocumentContentChangeEvent) error {
	return c.notify("textDocument/didChange", DidChangeTextDocumentParams{
		TextDocument: VersionedTextDocumentIdentifier{
			URI:     uri,
			Version: version,
		},
		ContentChanges: changes,
	})
}

// DidSave sends a textDocument/didSave notification.
func (c *Client) DidSave(uri string) error {
	return c.notify("textDocument/didSave", DidSaveTextDocumentParams{
		TextDocument: TextDocumentIdentifier{URI: uri},
	})
}

// DidClose sends a textDocument/didClose notification.
func (c *Client) DidClose(uri string) error {
	return c.notify("textDocument/didClose", DidCloseTextDocumentParams{
		TextDocument: TextDocumentIdentifier{URI: uri},
	})
}

// DidChangeConfiguration notifies the server that configuration changed,
// prompting servers that pull settings (e.g. pyright) to re-request them via
// workspace/configuration.
func (c *Client) DidChangeConfiguration(settings any) error {
	return c.notify("workspace/didChangeConfiguration", map[string]any{"settings": settings})
}

// Hover sends a textDocument/hover request.
func (c *Client) Hover(ctx context.Context, uri string, line, character int) (*Hover, error) {
	params := TextDocumentPositionParams{
		TextDocument: TextDocumentIdentifier{URI: uri},
		Position:     Position{Line: line, Character: character},
	}
	var result Hover
	if err := c.call(ctx, "textDocument/hover", params, &result); err != nil {
		return nil, err
	}
	// Server returns null for no hover info
	if result.Contents == nil {
		return nil, nil
	}
	return &result, nil
}

// Definition sends a textDocument/definition request.
func (c *Client) Definition(ctx context.Context, uri string, line, character int) ([]Location, error) {
	params := TextDocumentPositionParams{
		TextDocument: TextDocumentIdentifier{URI: uri},
		Position:     Position{Line: line, Character: character},
	}

	var raw json.RawMessage
	if err := c.call(ctx, "textDocument/definition", params, &raw); err != nil {
		return nil, err
	}
	if raw == nil || string(raw) == "null" {
		return nil, nil
	}

	// Definition can return Location | Location[] — normalize to slice
	var locations []Location
	if err := json.Unmarshal(raw, &locations); err != nil {
		var single Location
		if err2 := json.Unmarshal(raw, &single); err2 != nil {
			return nil, fmt.Errorf("unmarshal definition result: %w", err)
		}
		locations = []Location{single}
	}
	return locations, nil
}

// DocumentSymbol sends a textDocument/documentSymbol request and returns the
// file's symbols normalized to the hierarchical DocumentSymbol shape.
func (c *Client) DocumentSymbol(ctx context.Context, uri string) ([]DocumentSymbol, error) {
	params := DocumentSymbolParams{
		TextDocument: TextDocumentIdentifier{URI: uri},
	}

	var raw json.RawMessage
	if err := c.call(ctx, "textDocument/documentSymbol", params, &raw); err != nil {
		return nil, err
	}
	return normalizeDocumentSymbols(raw)
}

// normalizeDocumentSymbols converts a raw textDocument/documentSymbol result
// into a slice of hierarchical DocumentSymbols.
//
// The LSP result is either DocumentSymbol[] (hierarchical, has selectionRange)
// or the legacy SymbolInformation[] (flat, has location). We disambiguate by
// inspecting the first element's keys: presence of "location" means the flat
// shape, which we convert element-by-element into flat DocumentSymbols. An
// empty array or JSON null yields an empty slice (not an error) — those are
// valid "no symbols" responses.
func normalizeDocumentSymbols(raw json.RawMessage) ([]DocumentSymbol, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}

	var elements []json.RawMessage
	if err := json.Unmarshal(raw, &elements); err != nil {
		return nil, fmt.Errorf("unmarshal documentSymbol result: %w", err)
	}
	if len(elements) == 0 {
		return nil, nil
	}

	// Peek at the first element to decide which shape the server returned.
	var probe map[string]json.RawMessage
	if err := json.Unmarshal(elements[0], &probe); err != nil {
		return nil, fmt.Errorf("unmarshal documentSymbol element: %w", err)
	}

	if _, isFlat := probe["location"]; isFlat {
		symbols := make([]DocumentSymbol, 0, len(elements))
		for _, el := range elements {
			var info symbolInformation
			if err := json.Unmarshal(el, &info); err != nil {
				return nil, fmt.Errorf("unmarshal SymbolInformation: %w", err)
			}
			symbols = append(symbols, DocumentSymbol{
				Name:           info.Name,
				Kind:           info.Kind,
				Range:          info.Location.Range,
				SelectionRange: info.Location.Range,
			})
		}
		return symbols, nil
	}

	var symbols []DocumentSymbol
	if err := json.Unmarshal(raw, &symbols); err != nil {
		return nil, fmt.Errorf("unmarshal DocumentSymbol[]: %w", err)
	}
	return symbols, nil
}

// Complete sends a textDocument/completion request.
func (c *Client) Complete(ctx context.Context, uri string, line, character int, triggerChar string) (*CompletionList, error) {
	params := CompletionParams{
		TextDocument: TextDocumentIdentifier{URI: uri},
		Position:     Position{Line: line, Character: character},
	}
	if triggerChar != "" {
		params.Context = &CompletionContext{
			TriggerKind:      CompletionTriggerCharacter,
			TriggerCharacter: triggerChar,
		}
	} else {
		params.Context = &CompletionContext{
			TriggerKind: CompletionTriggerInvoked,
		}
	}

	var raw json.RawMessage
	if err := c.call(ctx, "textDocument/completion", params, &raw); err != nil {
		return nil, err
	}
	if raw == nil || string(raw) == "null" {
		return nil, nil
	}

	// Completion can return CompletionList | CompletionItem[] — normalize
	var list CompletionList
	if err := json.Unmarshal(raw, &list); err == nil && (list.Items != nil || list.IsIncomplete) {
		return &list, nil
	}

	var items []CompletionItem
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil, fmt.Errorf("unmarshal completion result: %w", err)
	}
	return &CompletionList{Items: items}, nil
}

// ResolveCompletionItem sends a completionItem/resolve request for a completion entry.
func (c *Client) ResolveCompletionItem(ctx context.Context, item CompletionItem) (*CompletionItem, error) {
	var resolved CompletionItem
	if err := c.call(ctx, "completionItem/resolve", item, &resolved); err != nil {
		return nil, err
	}
	return &resolved, nil
}

// Done returns a channel that is closed when the read loop exits
// (transport closed or server process exited).
func (c *Client) Done() <-chan struct{} {
	return c.readDone
}

// --- internal ---

// call sends a JSON-RPC request and waits for the response.
// If the caller does not set a deadline, DefaultRequestTimeout is applied.
func (c *Client) call(ctx context.Context, method string, params any, result any) error {
	// Apply default timeout if caller provided no deadline
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, defaultRequestTimeout)
		defer cancel()
	}

	id := c.nextID.Add(1)

	paramsJSON, err := json.Marshal(params)
	if err != nil {
		return fmt.Errorf("marshal params: %w", err)
	}

	idJSON, _ := json.Marshal(id)

	msg := &JSONRPCMessage{
		JSONRPC: "2.0",
		ID:      idJSON,
		Method:  method,
		Params:  paramsJSON,
	}

	ch := make(chan *JSONRPCMessage, 1)
	c.pendingMu.Lock()
	c.pending[id] = ch
	c.pendingMu.Unlock()

	if err := c.transport.Send(msg); err != nil {
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return fmt.Errorf("send %s: %w", method, err)
	}

	select {
	case resp := <-ch:
		return c.handleResponse(resp, result)
	case <-ctx.Done():
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		_ = c.notify("$/cancelRequest", map[string]any{"id": id})
		return ctx.Err()
	case <-c.readDone:
		// Check if a response arrived before readDone
		select {
		case resp := <-ch:
			return c.handleResponse(resp, result)
		default:
		}
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return fmt.Errorf("server connection closed while waiting for %s", method)
	}
}

// handleResponse extracts the result or error from a JSON-RPC response.
func (c *Client) handleResponse(resp *JSONRPCMessage, result any) error {
	if resp.Error != nil {
		return resp.Error
	}
	if result == nil {
		return nil
	}
	if resp.Result == nil || string(resp.Result) == "null" {
		return nil
	}
	return json.Unmarshal(resp.Result, result)
}

// notify sends a JSON-RPC notification (no ID, no response expected).
func (c *Client) notify(method string, params any) error {
	var paramsJSON json.RawMessage
	if params != nil {
		var err error
		paramsJSON, err = json.Marshal(params)
		if err != nil {
			return fmt.Errorf("marshal params: %w", err)
		}
	}

	return c.transport.Send(&JSONRPCMessage{
		JSONRPC: "2.0",
		Method:  method,
		Params:  paramsJSON,
	})
}

// readLoop continuously reads messages from the transport and dispatches them.
func (c *Client) readLoop() {
	defer close(c.readDone)

	for {
		msg, err := c.transport.Receive()
		if err != nil {
			if err == io.EOF {
				return
			}
			// Suppress expected errors during shutdown (e.g., closed pipe)
			c.stateMu.RLock()
			shuttingDown := c.state == ClientStateShuttingDown || c.state == ClientStateStopped
			c.stateMu.RUnlock()
			if !shuttingDown {
				log.Printf("lsp: read error: %v", err)
			}
			return
		}

		if msg.IsResponse() {
			c.dispatchResponse(msg)
		} else if msg.IsNotification() {
			c.dispatchNotification(msg.Method, msg.Params)
		} else if msg.IsRequest() {
			c.respondToServerRequest(msg)
		}
	}
}

// dispatchNotification handles server notifications asynchronously to avoid
// blocking the read loop. Panics in the handler are recovered.
func (c *Client) dispatchNotification(method string, params json.RawMessage) {
	if c.handler == nil {
		return
	}
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("lsp: panic in notification handler for %s: %v", method, r)
			}
		}()
		c.handler(method, params)
	}()
}

// dispatchResponse routes a response to the waiting caller.
func (c *Client) dispatchResponse(msg *JSONRPCMessage) {
	var id int64
	if err := json.Unmarshal(msg.ID, &id); err != nil {
		log.Printf("lsp: cannot parse response ID: %v", err)
		return
	}

	c.pendingMu.Lock()
	ch, ok := c.pending[id]
	if ok {
		delete(c.pending, id)
	}
	c.pendingMu.Unlock()

	if ok {
		ch <- msg
	}
}

// respondToServerRequest dispatches a server-to-client request to the registered
// handler if any; otherwise (or when the handler declines) it replies -32601.
func (c *Client) respondToServerRequest(msg *JSONRPCMessage) {
	c.srhMu.RLock()
	h := c.serverRequestHandler
	c.srhMu.RUnlock()

	resp := &JSONRPCMessage{JSONRPC: "2.0", ID: msg.ID}

	if h != nil {
		result, handled, rpcErr := h(msg.Method, msg.Params)
		if handled {
			if rpcErr != nil {
				resp.Error = rpcErr
			} else if data, err := json.Marshal(result); err != nil {
				resp.Error = &JSONRPCError{Code: -32603, Message: "marshal server-request result: " + err.Error()}
			} else {
				resp.Result = data
			}
			if err := c.transport.Send(resp); err != nil {
				log.Printf("lsp: failed to respond to server request %s: %v", msg.Method, err)
			}
			return
		}
	}

	log.Printf("lsp: unhandled server request %s -> -32601", msg.Method)
	resp.Error = &JSONRPCError{Code: -32601, Message: "method not found"}
	if err := c.transport.Send(resp); err != nil {
		log.Printf("lsp: failed to respond to server request %s: %v", msg.Method, err)
	}
}
