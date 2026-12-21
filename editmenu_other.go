//go:build !darwin || !cgo

package main

// Only macOS builds an Edit menu (buildAppMenu), and its builds use cgo, so
// these never run.
func nativeUndo() {}
func nativeRedo() {}
