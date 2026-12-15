//go:build !windows

package runprofile

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// waitForStepPreparing waits until the pipeline's first step is marked running.
// waitForStepRunning would wait for its process, which the env file holds back.
func waitForStepPreparing(t *testing.T, e *Executor, pipelineID string) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		e.mu.Lock()
		cr := e.compounds[e.activeByProfile[pipelineID]]
		running := cr != nil && cr.plan[0].step.State == CompoundStepRunning
		e.mu.Unlock()
		if running {
			return
		}
	}
	t.Fatal("the pipeline did not reach its first step")
}

// openPipeWriter connects to the pipe once something reads it, and fails the
// test instead of blocking when nothing does.
func openPipeWriter(t *testing.T, pipe string) *os.File {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		if w, err := os.OpenFile(pipe, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			return w
		}
	}
	t.Fatal("nothing reads the pipe")
	return nil
}

func sendToPipe(t *testing.T, w *os.File, text string) {
	t.Helper()
	if _, err := w.WriteString(text); err != nil {
		t.Fatal(err)
	}
}

// stopWithin fails the test when stop hangs or reports failure.
func stopWithin(t *testing.T, stop func() bool) {
	t.Helper()
	stopped := make(chan bool, 1)
	go func() { stopped <- stop() }()
	select {
	case ok := <-stopped:
		if !ok {
			t.Fatal("stopping failed")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("Stop is still waiting for the env file")
	}
}

// A pipeline step whose env file is a pipe waits for whoever writes to it, as
// with the .env files 1Password mounts. Stop has to end that wait, and leave no
// reader behind: one would take the variables meant for the next run.
func TestStopEndsAPipelineWaitingOnItsEnvFile(t *testing.T) {
	stop := func(e *Executor) bool { return e.Stop("pipeline") == nil }
	for _, tc := range []struct {
		name   string
		writes bool          // a writer connects, sends a line and stalls
		settle time.Duration // lets the step reach the pipe before Stop
		stop   func(*Executor) bool
	}{
		{"stopped before the pipe is opened", false, 0, stop},
		{"nobody writes", false, 100 * time.Millisecond, stop},
		{"the writer stalls", true, 100 * time.Millisecond, stop},
		{"everything is stopped", true, 100 * time.Millisecond, func(e *Executor) bool { return e.StopAll(20 * time.Second) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			pipe := filepath.Join(root, ".env")
			if err := syscall.Mkfifo(pipe, 0o600); err != nil {
				t.Fatal(err)
			}
			step := newTestProfile("step", `printf %s "$TOKEN" > out`)
			step.EnvFile = pipe
			pipeline := RunProfile{ID: "pipeline", Name: "pipeline", Type: ProfileTypeCompound, Steps: []string{"step"}}
			spy := &emitSpy{}
			e := NewExecutor(spy.emit, nil)
			if err := e.StartCompound(root, pipeline, []RunProfile{step}); err != nil {
				t.Fatal(err)
			}
			waitForStepPreparing(t, e, "pipeline")
			if tc.writes {
				w := openPipeWriter(t, pipe)
				defer func() { _ = w.Close() }()
				sendToPipe(t, w, "TOKEN=old\n")
			}
			time.Sleep(tc.settle)

			stopWithin(t, func() bool { return tc.stop(e) })

			snaps := waitForCompoundSnapshot(t, spy, RunStateStopped, 5*time.Second)
			if got := snaps[len(snaps)-1].Steps[0]; got.State != CompoundStepStopped || got.ErrorMessage != "" {
				t.Errorf("step ended %q with error %q, want stopped and no error", got.State, got.ErrorMessage)
			}
			if _, err := os.Stat(filepath.Join(root, "out")); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("the command ran: %v", err)
			}
			if w, err := os.OpenFile(pipe, os.O_WRONLY|syscall.O_NONBLOCK, 0); !errors.Is(err, syscall.ENXIO) {
				_ = w.Close()
				t.Errorf("opening the pipe to write: %v, want ENXIO because nothing reads it", err)
			}
		})
	}
}

func TestPipelineReadsItsEnvFileAfterAStoppedRun(t *testing.T) {
	root := t.TempDir()
	pipe := filepath.Join(root, ".env")
	if err := syscall.Mkfifo(pipe, 0o600); err != nil {
		t.Fatal(err)
	}
	step := newTestProfile("step", `printf %s "$TOKEN" > out`)
	step.EnvFile = pipe
	pipeline := RunProfile{ID: "pipeline", Name: "pipeline", Type: ProfileTypeCompound, Steps: []string{"step"}}
	e := NewExecutor((&emitSpy{}).emit, nil)
	start := func() {
		t.Helper()
		if err := e.StartCompound(root, pipeline, []RunProfile{step}); err != nil {
			t.Fatal(err)
		}
		waitForStepPreparing(t, e, "pipeline")
	}

	start()
	stopWithin(t, func() bool { return e.Stop("pipeline") == nil })

	start()
	w := openPipeWriter(t, pipe)
	sendToPipe(t, w, "TOKEN=new\n")
	_ = w.Close()
	if !waitForCompoundState(e, "pipeline", RunStateSuccess, 10*time.Second) {
		t.Fatalf("second run ended %q", e.GetStatus("pipeline").State)
	}
	if out, err := os.ReadFile(filepath.Join(root, "out")); err != nil || string(out) != "new" {
		t.Errorf("the command saw TOKEN=%q, %v; want new", out, err)
	}
}

// Two runs may wait on one pipe. Stopping the first must not wake the second,
// which would start its command without the variables.
func TestStoppedPipelineLeavesAnotherReaderWaiting(t *testing.T) {
	root := t.TempDir()
	pipe := filepath.Join(root, ".env")
	if err := syscall.Mkfifo(pipe, 0o600); err != nil {
		t.Fatal(err)
	}
	step := newTestProfile("step", "true")
	step.EnvFile = pipe
	pipeline := RunProfile{ID: "pipeline", Name: "pipeline", Type: ProfileTypeCompound, Steps: []string{"step"}}
	e := NewExecutor((&emitSpy{}).emit, nil)
	other := make(chan map[string]string, 1)
	go func() {
		env, _ := ParseEnvFile(t.Context(), pipe)
		other <- env
	}()
	if err := e.StartCompound(root, pipeline, []RunProfile{step}); err != nil {
		t.Fatal(err)
	}
	waitForStepPreparing(t, e, "pipeline")
	time.Sleep(100 * time.Millisecond)
	stopWithin(t, func() bool { return e.Stop("pipeline") == nil })
	select {
	case env := <-other:
		t.Fatalf("the other reader ended with %v before anything was written", env)
	case <-time.After(200 * time.Millisecond):
	}
	w := openPipeWriter(t, pipe)
	sendToPipe(t, w, "TOKEN=new\n")
	_ = w.Close()
	select {
	case env := <-other:
		if env["TOKEN"] != "new" {
			t.Errorf("the other reader got %v, want TOKEN=new", env)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the other reader is still waiting")
	}
}
