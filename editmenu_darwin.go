//go:build darwin && cgo

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa
#import <Cocoa/Cocoa.h>

// Sends undo: or redo: down the key window's responder chain, as the Edit
// menu role would. Async: menu callbacks may run on AppKit's own thread.
static void firn_native_history(int redo) {
	dispatch_async(dispatch_get_main_queue(), ^{
		[NSApp sendAction:(redo ? @selector(redo:) : @selector(undo:)) to:nil from:nil];
	});
}
*/
import "C"

// nativeUndo and nativeRedo are what Edit > Undo and Redo do when the key
// window is not a Firn window, such as the Open Folder sheet (#786).
func nativeUndo() { C.firn_native_history(0) }
func nativeRedo() { C.firn_native_history(1) }
