//go:build linux && cgo && gtk3

package main

/*
#cgo pkg-config: gtk+-3.0
#include <gtk/gtk.h>

// g_object_set is variadic, which cgo cannot call directly.
static void firn_prefer_dark_theme(void) {
	GtkSettings *settings = gtk_settings_get_default();
	if (settings != NULL) {
		g_object_set(settings, "gtk-application-prefer-dark-theme", TRUE, NULL);
	}
}
*/
import "C"

import (
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// preferDarkGTKTheme asks GTK3 for the dark variant of the current theme, so
// the title bar GTK draws matches Firn's dark-only window (#645). GTK3's
// Adwaita ignores the desktop's prefer-dark colour scheme unless the
// application asks itself, and Wails has no option for it. It is set in
// process, not through GTK_THEME, which every program started from Firn's
// terminal would inherit.
//
// GtkSettings exists only once GTK is initialised, which happens inside
// g_application_run, so the call waits for application startup and runs on
// the GTK thread. The setting is live, so windows already shown repaint.
func preferDarkGTKTheme(wapp *application.App) {
	wapp.Event.OnApplicationEvent(events.Linux.ApplicationStartup, func(*application.ApplicationEvent) {
		application.InvokeSync(func() { C.firn_prefer_dark_theme() })
	})
}
