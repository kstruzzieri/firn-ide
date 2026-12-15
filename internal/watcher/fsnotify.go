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

	// Watch the resolved tree: WalkDir does not follow a symlinked root, and
	// fsnotify's kqueue Add follows only one link. Events are re-spelled under
	// path so they match the paths the file tree and open tabs hold (#564).
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		resolved = path
	}
	if err := w.addRecursive(fw, entries, resolved); err != nil {
		entries.close()
		_ = w.stopLocked()
		return err
	}

	// Start event processing goroutine
	w.stopCh = make(chan struct{})
	w.done = make(chan struct{})
	go w.processEvents(ctx, fw, entries, respell(resolved, path, callback))

	return nil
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

func (w *FSNotifyWatcher) processEvents(ctx context.Context, fw *fsnotify.Watcher, entries *entryWatches, callback func(FileEvent)) {
	defer close(w.done)
	defer entries.close()
	for {
		select {
		case <-ctx.Done():
			return
		case <-w.stopCh:
			return
		case event, ok := <-fw.Events:
			if !ok {
				return
			}
			w.handleEvent(fw, entries, event, callback)
		case fd := <-entries.events:
			for _, event := range entries.changes(fd, fw) {
				w.handleEvent(fw, entries, event, callback)
			}
		case _, ok := <-fw.Errors:
			if !ok {
				return
			}
			// Errors are logged but watching continues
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
		err := w.watcher.Close()
		w.watcher = nil
		return err
	}
	return nil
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
