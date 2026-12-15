package watcher

import (
	"errors"
	"log"
	"os"
	"path/filepath"

	"github.com/fsnotify/fsnotify"
	"golang.org/x/sys/unix"
)

// On macOS fsnotify watches a link's target and skips FIFOs. It considers
// their names already seen, so replacing either can disappear from the event
// stream (#735). Listen for changes to the containing directory and compare
// only those entries, without ever opening the pipe or following the link.
// One kqueue serves the workspace, created only when needed.
type entryWatches struct {
	queue  int
	dirs   map[int]*watchedDir
	byPath map[string]*watchedDir
	events chan int
	stop   chan struct{}
	done   chan struct{}
}

type watchedDir struct {
	file    *os.File
	entries map[string]os.FileInfo
}

func (w *entryWatches) start() error {
	queue, err := unix.Kqueue()
	if err != nil {
		return err
	}
	unix.CloseOnExec(queue)
	// Wake the blocking kevent on close, even when the last link is gone.
	wake := unix.Kevent_t{Filter: unix.EVFILT_USER, Flags: unix.EV_ADD | unix.EV_CLEAR}
	if err := submitChange(queue, wake); err != nil {
		_ = unix.Close(queue)
		return err
	}
	w.queue = queue
	w.dirs = make(map[int]*watchedDir)
	w.byPath = make(map[string]*watchedDir)
	w.events = make(chan int)
	w.stop = make(chan struct{})
	w.done = make(chan struct{})
	go w.read()
	return nil
}

func submitChange(queue int, change unix.Kevent_t) error {
	for {
		_, err := unix.Kevent(queue, []unix.Kevent_t{change}, nil, nil)
		if !errors.Is(err, unix.EINTR) {
			return err
		}
	}
}

// The watcher's event loop owns the maps. Only this blocking wait runs
// separately, and never calls fsnotify or a client callback.
func (w *entryWatches) read() {
	defer close(w.done)
	var events [1]unix.Kevent_t
	for {
		n, err := unix.Kevent(w.queue, nil, events[:], nil)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		if err != nil {
			log.Printf("watcher: waiting for directory changes: %v", err)
			return
		}
		if n == 0 {
			continue
		}
		if events[0].Filter == unix.EVFILT_USER {
			return
		}
		select {
		case w.events <- int(events[0].Ident):
		case <-w.stop:
			return
		}
	}
}

func (w *entryWatches) add(path string, info os.FileInfo) {
	dir := filepath.Dir(path)
	d := w.byPath[dir]
	if d == nil {
		var err error
		d, err = w.watchDir(dir)
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				log.Printf("watcher: watching entries of %s: %v", dir, err)
			}
			return
		}
	}
	// Do not overwrite the old identity if fsnotify saw a creation first.
	if _, seen := d.entries[path]; !seen {
		d.entries[path] = info
	}
}

func (w *entryWatches) watchDir(dir string) (*watchedDir, error) {
	if w.events == nil {
		if err := w.start(); err != nil {
			return nil, err
		}
	}
	fd, err := unix.Open(dir, unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_EVTONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), dir)
	var change unix.Kevent_t
	unix.SetKevent(&change, fd, unix.EVFILT_VNODE, unix.EV_ADD|unix.EV_CLEAR)
	change.Fflags = unix.NOTE_WRITE | unix.NOTE_DELETE | unix.NOTE_RENAME
	if err := submitChange(w.queue, change); err != nil {
		_ = file.Close()
		return nil, err
	}
	d := &watchedDir{file: file, entries: make(map[string]os.FileInfo)}
	w.dirs[fd] = d
	w.byPath[dir] = d
	return d, nil
}

// A removed dangling link may have no fsnotify descriptor to detach. Keep
// watching its name until it reappears, even across separate directory events.
func (w *entryWatches) changes(fd int, fw *fsnotify.Watcher) []fsnotify.Event {
	d := w.dirs[fd]
	if d == nil {
		return nil
	}
	dir := d.file.Name()
	old, err := d.file.Stat()
	current, statErr := os.Lstat(dir)
	moved := err != nil || statErr != nil || !os.SameFile(old, current)
	var events []fsnotify.Event
	for path, prev := range d.entries {
		if moved {
			_ = fw.Remove(path)
			continue
		}
		info, err := os.Lstat(path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			continue
		}
		if (info == nil && prev == nil) || os.SameFile(info, prev) {
			continue
		}
		// Detach the old target. Once a regular file takes its place,
		// let fsnotify deliver subsequent writes to the new file.
		removeErr := fw.Remove(path)
		op := fsnotify.Remove
		if info != nil {
			op = fsnotify.Create
			if info.Mode().IsRegular() {
				if err := fw.Add(path); err != nil && !errors.Is(err, os.ErrNotExist) {
					log.Printf("watcher: watching replacement %s: %v", path, err)
				}
			}
		}
		switch {
		case info == nil && removeErr != nil:
			// fsnotify still considers this name seen.
			d.entries[path] = nil
		case info != nil && info.Mode()&watchedEntryTypes != 0:
			d.entries[path] = info
		default:
			delete(d.entries, path)
		}
		events = append(events, fsnotify.Event{Name: path, Op: op})
	}
	if moved || len(d.entries) == 0 {
		delete(w.dirs, fd)
		delete(w.byPath, dir)
		_ = d.file.Close()
	}
	return events
}

func (w *entryWatches) close() {
	if w.events == nil {
		return
	}
	close(w.stop)
	_ = submitChange(w.queue, unix.Kevent_t{Filter: unix.EVFILT_USER, Fflags: unix.NOTE_TRIGGER})
	<-w.done
	for _, d := range w.dirs {
		_ = d.file.Close()
	}
	_ = unix.Close(w.queue)
}
