package lsp

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"
)

// mockServerMain is the entry point for the mock LSP server subprocess.
// It reads JSON-RPC messages from stdin and responds appropriately.
// Invoked via: go test -run TestMockServerProcess
func mockServerMain() {
	reader := bufio.NewReaderSize(os.Stdin, 64*1024)
	writer := os.Stdout
	codec := NewCodec(reader, writer)

	var initialized bool

	for {
		msg, err := codec.ReadMessage()
		if err != nil {
			if err == io.EOF {
				os.Exit(0)
			}
			fmt.Fprintf(os.Stderr, "mock: read error: %v\n", err)
			os.Exit(1)
		}

		if msg.IsNotification() {
			handleMockNotification(msg, &initialized)
			continue
		}

		if msg.IsRequest() {
			resp := handleMockRequest(msg, initialized)
			if err := codec.WriteMessage(resp); err != nil {
				fmt.Fprintf(os.Stderr, "mock: write error: %v\n", err)
				os.Exit(1)
			}
			continue
		}
	}
}

func handleMockNotification(msg *JSONRPCMessage, initialized *bool) {
	switch msg.Method {
	case "initialized":
		*initialized = true
	case "exit":
		os.Exit(0)
	case "textDocument/didOpen", "textDocument/didChange", "textDocument/didSave", "textDocument/didClose":
		// Process document notifications — for the mock we emit diagnostics on didOpen/didChange
		if msg.Method == "textDocument/didOpen" || msg.Method == "textDocument/didChange" {
			emitMockDiagnostics(msg)
		}
	}
}

func handleMockRequest(msg *JSONRPCMessage, initialized bool) *JSONRPCMessage {
	switch msg.Method {
	case "initialize":
		if stderr := os.Getenv("FIRN_MOCK_LSP_INITIALIZE_STDERR"); stderr != "" {
			fmt.Fprint(os.Stderr, stderr)
			os.Exit(2)
		}
		if delay := os.Getenv("FIRN_MOCK_LSP_INITIALIZE_DELAY_MS"); delay != "" {
			ms, err := strconv.Atoi(delay)
			if err == nil && ms > 0 {
				time.Sleep(time.Duration(ms) * time.Millisecond)
			}
		}
		return respondWithResult(msg.ID, InitializeResult{
			Capabilities: ServerCapabilities{
				TextDocumentSync:       mustJSON(TextDocumentSyncOptions{OpenClose: true, Change: TextDocumentSyncFull}),
				CompletionProvider:     mustJSON(map[string]any{"triggerCharacters": []string{".", ":"}}),
				HoverProvider:          mustJSON(true),
				DefinitionProvider:     mustJSON(true),
				DocumentSymbolProvider: mustJSON(true),
			},
		})

	case "shutdown":
		if delay := os.Getenv("FIRN_MOCK_LSP_SHUTDOWN_DELAY_MS"); delay != "" {
			ms, err := strconv.Atoi(delay)
			if err == nil && ms > 0 {
				time.Sleep(time.Duration(ms) * time.Millisecond)
			}
		}
		return respondWithResult(msg.ID, nil)

	case "textDocument/hover":
		return respondWithResult(msg.ID, Hover{
			Contents: mustJSON(MarkupContent{Kind: "markdown", Value: "**mock hover**"}),
		})

	case "textDocument/definition":
		var params TextDocumentPositionParams
		_ = json.Unmarshal(msg.Params, &params)
		return respondWithResult(msg.ID, Location{
			URI:   params.TextDocument.URI,
			Range: Range{Start: Position{Line: 0, Character: 0}, End: Position{Line: 0, Character: 10}},
		})

	case "textDocument/documentSymbol":
		// Return a small hierarchical DocumentSymbol[] result.
		return respondWithResult(msg.ID, []DocumentSymbol{
			{
				Name:           "Widget",
				Kind:           5, // Class
				Range:          Range{Start: Position{Line: 0, Character: 0}, End: Position{Line: 10, Character: 1}},
				SelectionRange: Range{Start: Position{Line: 0, Character: 6}, End: Position{Line: 0, Character: 12}},
				Children: []DocumentSymbol{
					{
						Name:           "render",
						Kind:           6, // Method
						Range:          Range{Start: Position{Line: 2, Character: 2}, End: Position{Line: 4, Character: 3}},
						SelectionRange: Range{Start: Position{Line: 2, Character: 2}, End: Position{Line: 2, Character: 8}},
					},
				},
			},
		})

	case "textDocument/completion":
		return respondWithResult(msg.ID, CompletionList{
			IsIncomplete: false,
			Items: []CompletionItem{
				{Label: "mockFunction", Kind: 3, Data: json.RawMessage(`{"id":1}`)}, // Function
				{Label: "mockVariable", Kind: 6, Detail: "mock var"},                // Variable
			},
		})

	case "completionItem/resolve":
		var item CompletionItem
		_ = json.Unmarshal(msg.Params, &item)
		item.Detail = "(method) mockFunction(value: string): boolean"
		return respondWithResult(msg.ID, item)

	default:
		return &JSONRPCMessage{
			JSONRPC: "2.0",
			ID:      msg.ID,
			Error:   &JSONRPCError{Code: -32601, Message: "method not found: " + msg.Method},
		}
	}
}

func emitMockDiagnostics(msg *JSONRPCMessage) {
	// Extract the document URI and the text the notification leaves it with;
	// the diagnostic quotes that text, so tests can tell what content the
	// server has.
	var uri, text string
	if strings.Contains(msg.Method, "didOpen") {
		var params DidOpenTextDocumentParams
		if err := json.Unmarshal(msg.Params, &params); err == nil {
			uri = params.TextDocument.URI
			text = params.TextDocument.Text
		}
	} else {
		var params DidChangeTextDocumentParams
		if err := json.Unmarshal(msg.Params, &params); err == nil {
			uri = params.TextDocument.URI
			if n := len(params.ContentChanges); n > 0 {
				text = params.ContentChanges[n-1].Text
			}
		}
	}
	if uri == "" {
		return
	}

	// Write a publishDiagnostics notification to stdout
	diag := PublishDiagnosticsParams{
		URI: uri,
		Diagnostics: []Diagnostic{
			{
				Range:    Range{Start: Position{Line: 0, Character: 0}, End: Position{Line: 0, Character: 5}},
				Severity: SeverityError,
				Message:  "mock error diagnostic: " + text,
				Source:   "mock",
			},
		},
	}

	paramsJSON, _ := json.Marshal(diag)
	notification := &JSONRPCMessage{
		JSONRPC: "2.0",
		Method:  "textDocument/publishDiagnostics",
		Params:  paramsJSON,
	}

	// Write directly to stdout with Content-Length framing
	data, _ := json.Marshal(notification)
	_, _ = fmt.Fprintf(os.Stdout, "Content-Length: %d\r\n\r\n%s", len(data), data)
}

func respondWithResult(id json.RawMessage, result any) *JSONRPCMessage {
	var resultJSON json.RawMessage
	if result != nil {
		resultJSON, _ = json.Marshal(result)
	} else {
		resultJSON = json.RawMessage("null")
	}
	return &JSONRPCMessage{
		JSONRPC: "2.0",
		ID:      id,
		Result:  resultJSON,
	}
}

func mustJSON(v any) json.RawMessage {
	data, _ := json.Marshal(v)
	return data
}
