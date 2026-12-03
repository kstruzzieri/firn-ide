package lsp

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestClient_InitializeAndShutdown(t *testing.T) {
	transport := startMockTransport(t)
	client := NewClient(transport, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := client.Initialize(ctx, "file:///tmp/test", nil); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	if client.State() != ClientStateReady {
		t.Errorf("State = %d, want %d (Ready)", client.State(), ClientStateReady)
	}

	// Check that server capabilities were stored
	caps := client.ServerCapabilities()
	if caps.HoverProvider == nil {
		t.Error("HoverProvider capability not stored")
	}
	if caps.DefinitionProvider == nil {
		t.Error("DefinitionProvider capability not stored")
	}
	if caps.DocumentSymbolProvider == nil {
		t.Error("DocumentSymbolProvider capability not stored")
	}

	if err := client.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}

	if client.State() != ClientStateStopped {
		t.Errorf("State after shutdown = %d, want %d (Stopped)", client.State(), ClientStateStopped)
	}
}

func TestClient_DoubleInitialize(t *testing.T) {
	transport := startMockTransport(t)
	client := NewClient(transport, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := client.Initialize(ctx, "file:///tmp/test", nil); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	// Second initialize should fail
	if err := client.Initialize(ctx, "file:///tmp/test", nil); err == nil {
		t.Error("expected error on double initialize")
	}

	_ = client.Shutdown(ctx)
}

func TestClient_Hover(t *testing.T) {
	transport := startMockTransport(t)
	client := NewClient(transport, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := client.Initialize(ctx, "file:///tmp/test", nil); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	hover, err := client.Hover(ctx, "file:///tmp/test/main.ts", 0, 0)
	if err != nil {
		t.Fatalf("Hover: %v", err)
	}
	if hover == nil {
		t.Fatal("Hover returned nil")
	}
	if hover.Contents == nil {
		t.Error("Hover contents is nil")
	}

	_ = client.Shutdown(ctx)
}

func TestClient_Definition(t *testing.T) {
	transport := startMockTransport(t)
	client := NewClient(transport, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := client.Initialize(ctx, "file:///tmp/test", nil); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	locs, err := client.Definition(ctx, "file:///tmp/test/main.ts", 5, 10)
	if err != nil {
		t.Fatalf("Definition: %v", err)
	}
	if len(locs) == 0 {
		t.Fatal("Definition returned no locations")
	}
	if locs[0].URI != "file:///tmp/test/main.ts" {
		t.Errorf("Definition URI = %q, want %q", locs[0].URI, "file:///tmp/test/main.ts")
	}

	_ = client.Shutdown(ctx)
}

func TestClient_DocumentSymbol(t *testing.T) {
	transport := startMockTransport(t)
	client := NewClient(transport, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := client.Initialize(ctx, "file:///tmp/test", nil); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	symbols, err := client.DocumentSymbol(ctx, "file:///tmp/test/main.ts")
	if err != nil {
		t.Fatalf("DocumentSymbol: %v", err)
	}
	if len(symbols) != 1 {
		t.Fatalf("got %d top-level symbols, want 1", len(symbols))
	}
	if symbols[0].Name != "Widget" || symbols[0].Kind != 5 {
		t.Errorf("top symbol = %q kind %d, want Widget kind 5", symbols[0].Name, symbols[0].Kind)
	}
	if len(symbols[0].Children) != 1 || symbols[0].Children[0].Name != "render" {
		t.Errorf("expected one child 'render', got %+v", symbols[0].Children)
	}

	_ = client.Shutdown(ctx)
}

func TestNormalizeDocumentSymbols(t *testing.T) {
	tests := []struct {
		name      string
		raw       string
		wantLen   int
		wantFirst string
		wantChild string // name of first child of first symbol, "" if none expected
		wantRange Range
	}{
		{
			name:    "null result",
			raw:     "null",
			wantLen: 0,
		},
		{
			name:    "empty array",
			raw:     "[]",
			wantLen: 0,
		},
		{
			name:      "hierarchical DocumentSymbol with children",
			raw:       `[{"name":"App","kind":5,"range":{"start":{"line":0,"character":0},"end":{"line":9,"character":1}},"selectionRange":{"start":{"line":0,"character":6},"end":{"line":0,"character":9}},"children":[{"name":"run","kind":6,"range":{"start":{"line":1,"character":2},"end":{"line":3,"character":3}},"selectionRange":{"start":{"line":1,"character":2},"end":{"line":1,"character":5}}}]}]`,
			wantLen:   1,
			wantFirst: "App",
			wantChild: "run",
			wantRange: Range{Start: Position{Line: 0, Character: 0}, End: Position{Line: 9, Character: 1}},
		},
		{
			name:      "flat SymbolInformation is converted and flattened",
			raw:       `[{"name":"helper","kind":12,"location":{"uri":"file:///a.ts","range":{"start":{"line":4,"character":0},"end":{"line":6,"character":1}}},"containerName":"mod"}]`,
			wantLen:   1,
			wantFirst: "helper",
			wantChild: "",
			// For the flat shape, both Range and SelectionRange come from location.range.
			wantRange: Range{Start: Position{Line: 4, Character: 0}, End: Position{Line: 6, Character: 1}},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := normalizeDocumentSymbols(json.RawMessage(tt.raw))
			if err != nil {
				t.Fatalf("normalizeDocumentSymbols: %v", err)
			}
			if len(got) != tt.wantLen {
				t.Fatalf("len = %d, want %d", len(got), tt.wantLen)
			}
			if tt.wantLen == 0 {
				return
			}
			if got[0].Name != tt.wantFirst {
				t.Errorf("first name = %q, want %q", got[0].Name, tt.wantFirst)
			}
			if got[0].Range != tt.wantRange {
				t.Errorf("first range = %+v, want %+v", got[0].Range, tt.wantRange)
			}
			if tt.wantChild == "" {
				if len(got[0].Children) != 0 {
					t.Errorf("expected no children, got %d", len(got[0].Children))
				}
			} else {
				if len(got[0].Children) != 1 || got[0].Children[0].Name != tt.wantChild {
					t.Errorf("expected child %q, got %+v", tt.wantChild, got[0].Children)
				}
			}
		})
	}
}

func TestNormalizeDocumentSymbols_FlatUsesLocationForSelection(t *testing.T) {
	// A flat SymbolInformation must map location.range to SelectionRange so
	// click-to-jump reveals the symbol even without a distinct selection range.
	raw := `[{"name":"x","kind":13,"location":{"uri":"file:///a.ts","range":{"start":{"line":2,"character":4},"end":{"line":2,"character":5}}}}]`
	got, err := normalizeDocumentSymbols(json.RawMessage(raw))
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("len = %d, want 1", len(got))
	}
	want := Range{Start: Position{Line: 2, Character: 4}, End: Position{Line: 2, Character: 5}}
	if got[0].SelectionRange != want {
		t.Errorf("SelectionRange = %+v, want %+v", got[0].SelectionRange, want)
	}
}

func TestClient_Completion(t *testing.T) {
	transport := startMockTransport(t)
	client := NewClient(transport, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := client.Initialize(ctx, "file:///tmp/test", nil); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	list, err := client.Complete(ctx, "file:///tmp/test/main.ts", 0, 0, ".")
	if err != nil {
		t.Fatalf("Complete: %v", err)
	}
	if list == nil || len(list.Items) == 0 {
		t.Fatal("Complete returned no items")
	}
	if list.Items[0].Label != "mockFunction" {
		t.Errorf("first completion label = %q, want %q", list.Items[0].Label, "mockFunction")
	}

	_ = client.Shutdown(ctx)
}

func TestClient_ResolveCompletionItem(t *testing.T) {
	transport := startMockTransport(t)
	client := NewClient(transport, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := client.Initialize(ctx, "file:///tmp/test", nil); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	resolved, err := client.ResolveCompletionItem(ctx, CompletionItem{
		Label: "mockFunction",
		Data:  json.RawMessage(`{"id":1}`),
	})
	if err != nil {
		t.Fatalf("ResolveCompletionItem: %v", err)
	}
	if resolved == nil {
		t.Fatal("ResolveCompletionItem returned nil")
	}
	if resolved.Detail != "(method) mockFunction(value: string): boolean" {
		t.Fatalf("resolved detail = %q", resolved.Detail)
	}

	_ = client.Shutdown(ctx)
}

func TestClient_DidOpenAndDiagnostics(t *testing.T) {
	transport := startMockTransport(t)

	var diagMu sync.Mutex
	var receivedDiag *PublishDiagnosticsParams

	client := NewClient(transport, func(method string, params json.RawMessage) {
		if method == "textDocument/publishDiagnostics" {
			diagMu.Lock()
			defer diagMu.Unlock()
			var d PublishDiagnosticsParams
			if err := json.Unmarshal(params, &d); err != nil {
				return
			}
			receivedDiag = &d
		}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := client.Initialize(ctx, "file:///tmp/test", nil); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	uri := "file:///tmp/test/main.ts"
	if err := client.DidOpen(uri, "typescript", 1, "const x: number = 'hello';"); err != nil {
		t.Fatalf("DidOpen: %v", err)
	}

	// Wait for diagnostic notification from mock server
	deadline := time.After(3 * time.Second)
	for {
		diagMu.Lock()
		got := receivedDiag
		diagMu.Unlock()

		if got != nil {
			if got.URI != uri {
				t.Errorf("diagnostic URI = %q, want %q", got.URI, uri)
			}
			if len(got.Diagnostics) == 0 {
				t.Error("expected at least one diagnostic")
			}
			break
		}

		select {
		case <-deadline:
			t.Fatal("timed out waiting for diagnostics")
		default:
			time.Sleep(10 * time.Millisecond)
		}
	}

	_ = client.Shutdown(ctx)
}

func TestClient_DidChangeThenClose(t *testing.T) {
	transport := startMockTransport(t)
	client := NewClient(transport, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := client.Initialize(ctx, "file:///tmp/test", nil); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	uri := "file:///tmp/test/main.ts"
	if err := client.DidOpen(uri, "typescript", 1, "const x = 1;"); err != nil {
		t.Fatalf("DidOpen: %v", err)
	}

	if err := client.DidChange(uri, 2, []TextDocumentContentChangeEvent{
		{Text: "const x = 2;"},
	}); err != nil {
		t.Fatalf("DidChange: %v", err)
	}

	if err := client.DidSave(uri); err != nil {
		t.Fatalf("DidSave: %v", err)
	}

	if err := client.DidClose(uri); err != nil {
		t.Fatalf("DidClose: %v", err)
	}

	_ = client.Shutdown(ctx)
}

func TestClient_RequestTimeout(t *testing.T) {
	// Use a transport that never responds to test timeout behavior
	transport := startMockTransport(t)
	client := NewClient(transport, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := client.Initialize(ctx, "file:///tmp/test", nil); err != nil {
		t.Fatalf("Initialize: %v", err)
	}

	// Use a very short timeout for the hover request
	shortCtx, shortCancel := context.WithTimeout(context.Background(), 1*time.Millisecond)
	defer shortCancel()

	// This may or may not timeout depending on how fast the mock responds.
	// The important thing is it doesn't hang or panic.
	_, _ = client.Hover(shortCtx, "file:///tmp/test/main.ts", 0, 0)

	_ = client.Shutdown(ctx)
}

// fakeTransport is an in-process Transport for driving server-to-client requests
// and capturing the client's responses, without a subprocess.
type fakeTransport struct {
	incoming chan *JSONRPCMessage // server to client (returned by Receive)
	outgoing chan *JSONRPCMessage // client to server (captured from Send)
	closed   chan struct{}
	once     sync.Once
}

func newFakeTransport() *fakeTransport {
	return &fakeTransport{
		incoming: make(chan *JSONRPCMessage, 16),
		outgoing: make(chan *JSONRPCMessage, 16),
		closed:   make(chan struct{}),
	}
}

func (f *fakeTransport) Send(msg *JSONRPCMessage) error {
	select {
	case f.outgoing <- msg:
		return nil
	case <-f.closed:
		return io.EOF
	}
}

func (f *fakeTransport) Receive() (*JSONRPCMessage, error) {
	select {
	case msg := <-f.incoming:
		return msg, nil
	case <-f.closed:
		return nil, io.EOF
	}
}

func (f *fakeTransport) Close() error {
	f.once.Do(func() { close(f.closed) })
	return nil
}

func TestClient_ServerConfigurationRequest_Handled(t *testing.T) {
	transport := newFakeTransport()
	client := NewClient(transport, nil)
	t.Cleanup(func() { _ = transport.Close() })

	client.SetServerRequestHandler(func(method string, _ json.RawMessage) (any, bool, *JSONRPCError) {
		if method != "workspace/configuration" {
			return nil, false, nil
		}
		return []any{
			map[string]any{"pythonPath": "/proj/.venv/bin/python", "venvPath": "/proj"},
			map[string]any{"extraPaths": []string{"src"}},
		}, true, nil
	})

	transport.incoming <- &JSONRPCMessage{
		JSONRPC: "2.0",
		ID:      json.RawMessage(`7`),
		Method:  "workspace/configuration",
		Params:  json.RawMessage(`{"items":[{"section":"python"},{"section":"python.analysis"}]}`),
	}

	select {
	case resp := <-transport.outgoing:
		if resp.Error != nil {
			t.Fatalf("response had error %+v, want result", resp.Error)
		}
		got := string(resp.Result)
		if !strings.Contains(got, `"pythonPath"`) || !strings.Contains(got, `"venvPath"`) || !strings.Contains(got, `"extraPaths"`) {
			t.Fatalf("response result missing python settings: %s", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for client response to workspace/configuration")
	}
}

func TestClient_UnknownServerRequest_MethodNotFound(t *testing.T) {
	transport := newFakeTransport()
	client := NewClient(transport, nil)
	t.Cleanup(func() { _ = transport.Close() })
	_ = client

	transport.incoming <- &JSONRPCMessage{
		JSONRPC: "2.0",
		ID:      json.RawMessage(`9`),
		Method:  "window/showMessageRequest",
		Params:  json.RawMessage(`{}`),
	}

	select {
	case resp := <-transport.outgoing:
		if resp.Error == nil || resp.Error.Code != -32601 {
			t.Fatalf("response = %+v, want error code -32601", resp.Error)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for -32601 response")
	}
}

// A server that stops reading stdin leaves the shutdown request's write
// blocked where the context cannot reach it. Shutdown must still return once
// its deadline passes, by closing the transport.
func TestClient_ShutdownClosesTransportWhenSendBlocksPastDeadline(t *testing.T) {
	transport := newFakeTransport()
	client := NewClient(transport, nil)
	t.Cleanup(func() { _ = transport.Close() })
	initializeOverFake(t, client, transport)
	fillOutgoing(transport)

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	returnsWithin(t, 2*time.Second, func() { _ = client.Shutdown(ctx) })
	select {
	case <-transport.closed:
	default:
		t.Error("transport not closed")
	}
}

// Not parallel: overrides package-level defaultRequestTimeout.
func TestClient_ShutdownAppliesDefaultTimeoutWhenCtxHasNoDeadline(t *testing.T) {
	prev := defaultRequestTimeout
	defaultRequestTimeout = 50 * time.Millisecond
	t.Cleanup(func() { defaultRequestTimeout = prev })

	transport := newFakeTransport()
	client := NewClient(transport, nil)
	t.Cleanup(func() { _ = transport.Close() })
	initializeOverFake(t, client, transport)
	fillOutgoing(transport)

	returnsWithin(t, 2*time.Second, func() { _ = client.Shutdown(context.Background()) })
	select {
	case <-transport.closed:
	default:
		t.Error("transport not closed")
	}
}

// A server that stops reading stdin mid-handshake leaves a write blocked
// where the context cannot reach it. Initialize must still fail once its
// deadline passes, by closing the transport.
func TestClient_InitializeClosesTransportWhenSendBlocksPastDeadline(t *testing.T) {
	transport := newFakeTransport()
	client := NewClient(transport, nil)
	t.Cleanup(func() { _ = transport.Close() })
	fillOutgoing(transport)

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	var err error
	returnsWithin(t, 2*time.Second, func() { err = client.Initialize(ctx, "file:///tmp/test", nil) })
	if err == nil {
		t.Error("Initialize succeeded with no server reading")
	}
	select {
	case <-transport.closed:
	default:
		t.Error("transport not closed")
	}
}

// Initialize releases its own deadline when it returns; that must not close
// the transport of a handshake that finished.
func TestClient_InitializeKeepsTransportOpen(t *testing.T) {
	transport := newFakeTransport()
	client := NewClient(transport, nil)
	t.Cleanup(func() { _ = transport.Close() })
	initializeOverFake(t, client, transport)
	select {
	case <-transport.closed:
		t.Fatal("a finished Initialize closed the transport")
	case <-time.After(50 * time.Millisecond):
	}
}

// initializeOverFake runs Initialize with no deadline and answers the
// initialize request the way a server would.
func initializeOverFake(t *testing.T, client *Client, transport *fakeTransport) {
	t.Helper()
	initErr := make(chan error, 1)
	go func() { initErr <- client.Initialize(context.Background(), "file:///tmp/test", nil) }()
	req := <-transport.outgoing
	transport.incoming <- &JSONRPCMessage{JSONRPC: "2.0", ID: req.ID, Result: json.RawMessage(`{"capabilities":{}}`)}
	if err := <-initErr; err != nil {
		t.Fatalf("Initialize: %v", err)
	}
}

// fillOutgoing fills the server's inbox so the next Send blocks until Close.
func fillOutgoing(transport *fakeTransport) {
	for len(transport.outgoing) < cap(transport.outgoing) {
		transport.outgoing <- &JSONRPCMessage{JSONRPC: "2.0"}
	}
}
