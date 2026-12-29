// Only included by the isolated build overlay. There is no fixture service,
// provider, command path or flag in the packaged application.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"

	"firn/internal/ai"
	"firn/internal/filesystem"
	"github.com/kstruzzieri/go-llm/agent"
	"github.com/kstruzzieri/go-llm/agent/interceptor"
	"github.com/kstruzzieri/go-llm/golem"
	"github.com/kstruzzieri/go-llm/provider"
)

const fixtureRun = "0951f7ce-1602-4dde-a509-b16b8cb7d746"

type fixtureScript struct{ calls []provider.ToolCall }

func (f *fixtureScript) add(name string, args map[string]string) {
	raw, err := json.Marshal(args)
	if err != nil {
		panic(err)
	}
	f.calls = append(f.calls, provider.ToolCall{ID: fmt.Sprint(len(f.calls) + 1), Type: "function", Function: provider.ToolCallFunction{Name: name, Arguments: raw}})
}

func (f *fixtureScript) Chat(_ context.Context, _ provider.ChatRequest, stream func(provider.ChatResponse) error) (agent.ModelResult, error) {
	response := provider.ChatResponse{Done: true, Content: "Review finished."}
	if len(f.calls) > 0 {
		response.Content = ""
		response.ToolCalls = f.calls[:1:1]
		f.calls = f.calls[1:]
	} else if stream != nil {
		if err := stream(response); err != nil {
			return agent.ModelResult{}, err
		}
	}
	return agent.ModelResult{Response: response}, nil
}

func installFixture(a *App) (*ApprovalBridge, func(), error) {
	dir, err := os.MkdirTemp("", "firn-file-review-")
	if err != nil {
		return nil, nil, err
	}
	remove := func() {
		if err := os.RemoveAll(dir); err != nil {
			log.Print("fixture cleanup failed")
		}
	}
	root, err := filepath.EvalSymlinks(dir)
	if err != nil {
		remove()
		return nil, nil, err
	}
	scope := ai.ApprovalScope{Chat: ai.ConversationIdentity{RepoEpoch: 1, WorkspaceID: "ws", ConversationID: "chat"}, Generation: 1, Policy: 1, Runtime: 1, Mode: "isolated", Root: root}
	guard := ai.LoadScopePolicy(filesystem.NewOS(), root).Guard("")
	b, err := ai.NewApprovalBroker(scope, guard)
	if err != nil {
		remove()
		return nil, nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	r, err := b.Begin(ctx, scope, fixtureRun)
	if err != nil {
		cancel()
		b.Close()
		remove()
		return nil, nil, err
	}
	bridge := &ApprovalBridge{app: a, broker: b, chat: scope.Chat}
	a.golemWin.approvals = bridge
	var workers sync.WaitGroup
	workers.Go(func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-b.Changes():
				a.emit("fixture:approval", nil)
			}
		}
	})
	workers.Go(func() {
		var terminal *ai.RelayedEvent
		var result agent.Result
		var runErr error
		defer func() {
			canceled := r.Context().Err() != nil
			r.FinishTurn(terminal != nil && terminal.Type == "run.finished", result, runErr)
			if terminal != nil {
				a.emit("fixture:turn", *terminal)
				return
			}
			state := "failed"
			if canceled {
				state = "canceled"
			}
			a.emit("fixture:status", ai.RunStatusEvent{Identity: ai.RunIdentity{RepoEpoch: 1, WorkspaceID: "ws", ConversationID: "chat", RunID: fixtureRun}, State: state})
		}()
		select {
		case <-r.Context().Done():
			return
		case <-time.After(14 * time.Second):
		}
		inv, err := interceptor.NewInvariants(interceptor.DefaultInvariants())
		if err != nil {
			log.Print("fixture invariant error")
			return
		}
		script, mounted, err := reviewScript(r)
		if err != nil {
			log.Print("fixture capture unavailable")
			return
		}
		names := make([]string, len(mounted))
		for i, tool := range mounted {
			names[i] = tool.Spec().Name
		}
		runtime, err := golem.New(r.Context(), golem.Options{
			Root: root, SessionStore: ai.NewMemorySessionStore(), Profile: golem.ProfileTrusted, Tools: mounted, ToolAllowlist: names,
			ScopeGuard: guard, DisableCompression: true,
			Orchestrator: agent.New(script, agent.ContextManager{}, agent.WithInterceptors(inv, interceptor.Egress{}, interceptor.ChildScopeDenials{})),
		})
		if err != nil {
			log.Print("fixture runtime error")
			return
		}
		defer func() { _ = runtime.Close() }()
		result, runErr = runtime.Run(r.Context(), golem.Turn{RunID: fixtureRun, ThreadID: "chat", Message: "Local fixture", Approver: r}, func(e golem.Event) error {
			switch e.Type {
			case "message.delta", "run.finished", "run.canceled", "run.failed":
				raw, err := json.Marshal(e)
				if err != nil {
					return err
				}
				event := ai.RelayedEvent{Protocol: e.Protocol, ThreadID: e.ThreadID, RunID: e.RunID, Seq: e.Seq, Type: e.Type, Payload: e.Payload, Raw: string(raw)}
				if e.Type == "message.delta" {
					a.emit("fixture:turn", event)
				} else {
					terminal = &event
				}
			}
			return nil
		})
		if runErr != nil && terminal != nil && terminal.Type == "run.finished" {
			terminal = nil
		}
	})
	return bridge, sync.OnceFunc(func() {
		b.Close()
		cancel()
		workers.Wait()
		remove()
	}), nil
}
