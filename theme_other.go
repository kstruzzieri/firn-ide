//go:build !(linux && cgo && gtk3)

package main

import "github.com/wailsapp/wails/v3/pkg/application"

// preferDarkGTKTheme is a no-op off the GTK3 Linux build: macOS and Windows
// windows take their dark appearance from their own window options.
func preferDarkGTKTheme(*application.App) {}
