//go:build !darwin

package watcher

import (
	"os"

	"github.com/fsnotify/fsnotify"
)

// These platforms already report entry replacements through fsnotify.
// A nil channel disables the additional select case.
type entryWatches struct{ events <-chan int }

func (*entryWatches) add(string, os.FileInfo)                         {}
func (*entryWatches) changes(int, *fsnotify.Watcher) []fsnotify.Event { return nil }
func (*entryWatches) close()                                          {}
