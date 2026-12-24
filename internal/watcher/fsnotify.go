package watcher

import (
	"context"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
)

// FSNotifyWatcher implements Watcher using fsnotify for OS-native file watching.
type FSNotifyWatcher struct {
	watcher     *fsnotify.Watcher
	config      WatcherConfig
	watchedPath string
	mu          sync.RWMutex
	stopCh      chan struct{}
	done        chan struct{}
	debouncer   *Debouncer
}

// NewFSNotifyWatcher creates a new file watcher with the given config.
func NewFSNotifyWatcher(config WatcherConfig) (*FSNotifyWatcher, error) {
	fw, err := fsnotify.NewWatcher()
	if err != nil {
		return nil, err
	}

	if config.DebounceMs == 0 {
		config.DebounceMs = 100
	}

	if config.ExcludePatterns == nil {
		config.ExcludePatterns = DefaultExcludePatterns()
	}

	return &FSNotifyWatcher{
		watcher: fw,
		config:  config,
	}, nil
}

// Verify FSNotifyWatcher implements Watcher interface.
var _ Watcher = (*FSNotifyWatcher)(nil)

func (w *FSNotifyWatcher) Watch(ctx context.Context, path string, callback func(FileEvent)) error {
	w.mu.Lock()
	defer w.mu.Unlock()

	if w.stopCh != nil {
		if err := w.stopLocked(); err != nil {
			return err
		}
	}

	if w.watcher == nil {
		fw, err := fsnotify.NewWatcher()
		if err != nil {
			return err
		}
		w.watcher = fw
	}

	w.watchedPath = path
	w.debouncer = NewDebouncer(time.Duration(w.config.DebounceMs) * time.Millisecond)
	fw := w.watcher
	entries := &entryWatches{}
	// Before the first Add: see pumpEvents.
	w.done = make(chan struct{})
	events := pumpEvents(fw, w.done)

	// Watch the resolved tree: WalkDir does not follow a symlinked root, and
	// fsnotify's kqueue Add follows only one link. Events are re-spelled under
	// path so they match the paths the file tree and open tabs hold (#564).
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		resolved = path
	}
	if err := w.addRecursive(fw, entries, resolved); err != nil {
		entries.close()
		close(w.done) // nobody will read the events
		w.done = nil
		_ = w.stopLocked()
		return err
	}

	// Start event processing goroutine
	w.stopCh = make(chan struct{})
	go w.processEvents(ctx, fw, events, entries, respell(resolved, path, callback))

	return nil
}

// pumpEvents takes fw's events as soon as they are reported and hands them on in
// order, however long the reader takes. On Windows fsnotify reports events and
// answers Add on one goroutine: once its small buffer is full it can do neither,
// and Firn, which adds new folders while it handles an event, would wait for
// that Add for good. Closing fw does not reliably end such an Add either.
//
// Closing done ends the reading, and what fw reports from then until it is
// closed is dropped. Firn has no use for the errors: watching goes on.
//
// ponytail: the queue has no limit. It holds a name per change not handled yet,
// which is small beside the files that caused them.
func pumpEvents(fw *fsnotify.Watcher, done <-chan struct{}) <-chan fsnotify.Event {
	out := make(chan fsnotify.Event)
	go func() {
		defer close(out)
		errs := fw.Errors
		var queue []fsnotify.Event
		for {
			var next fsnotify.Event
			var ready chan<- fsnotify.Event // nil, which never proceeds, while the queue is empty
			if len(queue) > 0 {
				next, ready = queue[0], out
			}
			select {
			case event, ok := <-fw.Events:
				if !ok {
					return
				}
				if done != nil {
					queue = append(queue, event)
				}
			case _, ok := <-errs:
				if !ok {
					errs = nil
				}
			case ready <- next:
				queue[0] = fsnotify.Event{}
				if queue = queue[1:]; len(queue) == 0 {
					queue = nil // a burst's memory goes with it
				}
			case <-done:
				done, queue = nil, nil
			}
		}
	}()
	return out
}

// respell wraps callback so event paths under resolved are reported under
// root instead. Paths outside resolved pass through unchanged.
func respell(resolved, root string, callback func(FileEvent)) func(FileEvent) {
	if resolved == root {
		return callback
	}
	sep := string(filepath.Separator)
	prefix := strings.TrimSuffix(resolved, sep) + sep
	under := func(p string) string {
		if p == resolved {
			return root
		}
		if rel, ok := strings.CutPrefix(p, prefix); ok {
			return filepath.Join(root, rel)
		}
		return p
	}
	return func(e FileEvent) {
		e.Path = under(e.Path)
		if e.OldPath != "" {
			e.OldPath = under(e.OldPath)
		}
		callback(e)
	}
}

const watchedEntryTypes = os.ModeSymlink | os.ModeNamedPipe

// addRecursive watches root and every directory beneath it. The walk does not
// follow symlinked subdirectories: the explorer does not expand them, and
// following them risks cycles.
func (w *FSNotifyWatcher) addRecursive(fw *fsnotify.Watcher, entries *entryWatches, root string) error {
	return filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			// Skip inaccessible paths
			return nil
		}

		if d.IsDir() {
			if w.shouldExclude(d.Name()) {
				return filepath.SkipDir
			}
			return fw.Add(path)
		}
		if d.Type()&watchedEntryTypes != 0 && !w.shouldExclude(d.Name()) {
			if info, err := d.Info(); err == nil {
				entries.add(path, info)
			}
		}
		return nil
	})
}

func (w *FSNotifyWatcher) shouldExclude(name string) bool {
	for _, pattern := range w.config.ExcludePatterns {
		if strings.HasPrefix(pattern, "*") {
			// Wildcard suffix match (e.g., "*.swp")
			suffix := pattern[1:]
			if strings.HasSuffix(name, suffix) {
				return true
			}
		} else if name == pattern {
			return true
		}
	}
	return false
}

func (w *FSNotifyWatcher) processEvents(ctx context.Context, fw *fsnotify.Watcher, events <-chan fsnotify.Event, entries *entryWatches, callback func(FileEvent)) {
	defer close(w.done)
	defer entries.close()
	for {
		select {
		case <-ctx.Done():
			return
		case <-w.stopCh:
			return
		case event, ok := <-events:
			if !ok {
				return
			}
			w.handleEvent(fw, entries, event, callback)
		case fd := <-entries.events:
			for _, event := range entries.changes(fd, fw) {
				w.handleEvent(fw, entries, event, callback)
			}
		}
	}
}

func (w *FSNotifyWatcher) handleEvent(fw *fsnotify.Watcher, entries *entryWatches, event fsnotify.Event, callback func(FileEvent)) {
	// Skip excluded files
	baseName := filepath.Base(event.Name)
	if w.shouldExclude(baseName) {
		return
	}

	fe := w.convertEvent(event)
	if fe == nil {
		return
	}

	// Debounce by path
	eventCopy := *fe
	w.debouncer.Debounce(event.Name, func() {
		callback(eventCopy)
	})

	// A directory moved into the tree can already contain links and subdirectories.
	if event.Has(fsnotify.Create) {
		info, err := os.Lstat(event.Name)
		if err != nil {
			return
		}
		if info.Mode()&watchedEntryTypes != 0 {
			entries.add(event.Name, info)
		} else if info.IsDir() {
			if err := w.addRecursive(fw, entries, event.Name); err != nil {
				log.Printf("watcher: adding directory %s: %v", event.Name, err)
			}
		}
	}
}

func (w *FSNotifyWatcher) convertEvent(event fsnotify.Event) *FileEvent {
	// Check if path exists to determine if it's a directory
	// For delete events, the path won't exist, so default to file
	info, statErr := os.Lstat(event.Name)
	isDir := statErr == nil && info.IsDir()

	fe := &FileEvent{
		Path:  event.Name,
		IsDir: isDir,
		Time:  time.Now(),
	}

	switch {
	case event.Has(fsnotify.Create):
		fe.Type = EventCreated
	case event.Has(fsnotify.Write):
		fe.Type = EventModified
	case event.Has(fsnotify.Remove):
		fe.Type = EventDeleted
	case event.Has(fsnotify.Rename):
		// fsnotify reports renames as rename on old path + create on new path
		// We emit deleted for the rename event (old path gone)
		fe.Type = EventRenamed
	case event.Has(fsnotify.Chmod):
		// Ignore chmod-only events
		return nil
	default:
		return nil
	}

	return fe
}

func (w *FSNotifyWatcher) Stop() error {
	w.mu.Lock()
	defer w.mu.Unlock()

	return w.stopLocked()
}

// Join the event loop before closing its descriptors or replacing its debouncer.
func (w *FSNotifyWatcher) stopLocked() error {
	if w.stopCh != nil {
		close(w.stopCh)
		<-w.done
		w.stopCh = nil
		w.done = nil
	}

	if w.debouncer != nil {
		w.debouncer.Stop()
		w.debouncer = nil
	}

	w.watchedPath = ""
	if w.watcher != nil {
		err := closeWatcher(w.watcher)
		w.watcher = nil
		return err
	}
	return nil
}

// closeTimeout is how long a stop waits for fsnotify to close.
const closeTimeout = 2 * time.Second

// closeWatcher closes fw, but does not wait for it forever: fsnotify's Windows
// backend loses the request to close when it is reporting an overflow at that
// moment, and Firn would never watch a folder again. The abandoned one reports
// to nobody.
func closeWatcher(fw *fsnotify.Watcher) error {
	closed := make(chan error, 1)
	go func() { closed <- fw.Close() }()
	select {
	case err := <-closed:
		return err
	case <-time.After(closeTimeout):
		log.Printf("watcher: the previous folder's watcher did not close; leaving it")
		return nil
	}
}

func (w *FSNotifyWatcher) IsWatching() bool {
	w.mu.RLock()
	defer w.mu.RUnlock()
	return w.watchedPath != ""
}

func (w *FSNotifyWatcher) WatchedPath() string {
	w.mu.RLock()
	defer w.mu.RUnlock()
	return w.watchedPath
}
