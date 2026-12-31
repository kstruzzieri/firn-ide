package runprofile

import (
	"fmt"
	"os"
	"runtime"

	"golang.org/x/sys/windows"
)

// Windows cannot byte-lock a directory. Name a kernel mutex by its physical
// identity so different paths to the same folder share it on this host.
func lockRecencyDir(dir string) (func(), error) {
	f, err := os.Open(dir)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &info); err != nil {
		return nil, err
	}
	name, err := windows.UTF16PtrFromString(fmt.Sprintf(`Global\Firn.RunRecency.%x.%x.%x`,
		info.VolumeSerialNumber, info.FileIndexHigh, info.FileIndexLow))
	if err != nil {
		return nil, err
	}
	mutex, err := windows.CreateMutex(nil, false, name)
	if err != nil && err != windows.ERROR_ALREADY_EXISTS {
		return nil, err
	}
	// Mutex ownership belongs to the OS thread, not the goroutine.
	runtime.LockOSThread()
	status, err := windows.WaitForSingleObject(mutex, 2000)
	if err != nil || (status != windows.WAIT_OBJECT_0 && status != windows.WAIT_ABANDONED) {
		runtime.UnlockOSThread()
		_ = windows.CloseHandle(mutex)
		if err == nil {
			err = windows.ERROR_TIMEOUT
		}
		return nil, err
	}
	return func() {
		_ = windows.ReleaseMutex(mutex)
		runtime.UnlockOSThread()
		_ = windows.CloseHandle(mutex)
	}, nil
}
