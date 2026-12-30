/* For LD_PRELOAD on Linux: after fork, getpid gives the ID of the parent until
   the child runs a program, as it sometimes does on macOS just after fork
   (fork-getpid.c). README.md, in this folder, says how to use it. */
#define _GNU_SOURCE
#include <sys/syscall.h>
#include <unistd.h>

static pid_t id;

__attribute__((constructor)) static void start(void) { id = syscall(SYS_getpid); }

pid_t getpid(void) { return id ? id : syscall(SYS_getpid); }
