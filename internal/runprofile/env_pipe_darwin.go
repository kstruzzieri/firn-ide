package runprofile

/*
#define _DARWIN_UNLIMITED_SELECT
#include <sys/select.h>

static int waitForEnvPipe(int fd, int wake, fd_set *read) {
	FD_SET(fd, read);
	FD_SET(wake, read);
	return select((fd > wake ? fd : wake) + 1, read, NULL, NULL, NULL);
}
*/
import "C"

// On Darwin poll and kqueue miss the last FIFO writer closing (Go issue
// 24164). select reports the close, even when there was no data. Firn's file
// watcher can take a project past the 1024 descriptors libc select allows by
// default. Use Darwin's unlimited select and size the bitmap for both fds.
func waitForEnvPipe(fd, wake int) error {
	read := make([]C.fd_set, max(fd, wake)/C.FD_SETSIZE+1)
	if n, err := C.waitForEnvPipe(C.int(fd), C.int(wake), &read[0]); n < 0 {
		return err
	}
	return nil
}
