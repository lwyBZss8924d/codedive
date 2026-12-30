#!/usr/bin/env bash
# Check the hosted Linux ABI from headers. Produces no C object or executable.
set -euo pipefail

"${CC:-cc}" -D_GNU_SOURCE -std=c11 -Wall -Wextra -Werror -fsyntax-only -x c - <<'C'
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <features.h>
#include <signal.h>
#include <spawn.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/prctl.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#if !defined(__linux__) || !defined(__x86_64__) || defined(__ILP32__) || \
    __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error Expected Linux x86-64 LP64 with little-endian byte order
#endif
#if !defined(__GLIBC__) || !defined(__GLIBC_PREREQ)
#error Expected glibc headers
#elif !__GLIBC_PREREQ(2, 34)
#error Expected glibc 2.34 or newer
#endif

_Static_assert(SYS_socket == 41 && SYS_io_uring_setup == 425 && SIGPIPE == 13 &&
               AF_UNIX == 1 && AF_INET == 2 && AF_INET6 == 10 &&
               offsetof(struct seccomp_data, args) == 16, "shell ABI");
_Static_assert(PR_SET_NO_NEW_PRIVS == 38 && PR_SET_SECCOMP == 22 && SECCOMP_MODE_FILTER == 2 &&
               AUDIT_ARCH_X86_64 == 0xc000003e && SECCOMP_RET_KILL_PROCESS == 0x80000000U &&
               (SECCOMP_RET_ERRNO | EPERM) == 0x50001 && SECCOMP_RET_ALLOW == 0x7fff0000,
               "socket filter ABI");
_Static_assert(sizeof(struct sock_filter) == 8 && sizeof(struct sock_fprog) == 16 &&
               offsetof(struct sock_fprog, filter) == 8 && offsetof(struct seccomp_data, nr) == 0 &&
               offsetof(struct seccomp_data, arch) == 4, "socket filter layout");
_Static_assert(sizeof(void *) == 8 && sizeof(short) == 2 &&
               sizeof(int) == 4 && sizeof(unsigned long) == 8, "scalar ABI");
_Static_assert(_Generic((pid_t)0, int: 1, default: 0) &&
               _Generic((id_t)0, unsigned int: 1, default: 0) &&
               sizeof(idtype_t) == sizeof(int), "wait identifiers");

#define FITS(type, words) \
    (sizeof(type) <= sizeof(uint64_t[words]) && _Alignof(type) <= _Alignof(uint64_t))

_Static_assert(FITS(posix_spawnattr_t, 48), "spawn attribute storage");
_Static_assert(FITS(posix_spawn_file_actions_t, 16), "spawn action storage");
_Static_assert(FITS(sigset_t, 16), "signal set storage");
_Static_assert(FITS(struct statvfs, 16) && offsetof(struct statvfs, f_blocks) == 16 &&
               offsetof(struct statvfs, f_bavail) == 32 && sizeof(fsblkcnt_t) == 8 &&
               ENOSPC == 28, "available filesystem blocks");
_Static_assert(_NSIG == 65 && __SIGRTMIN == 32 && offsetof(sigset_t, __val) == 0 &&
               sizeof(((sigset_t *)0)->__val[0]) == 8, "child signal disposition set");
_Static_assert(SOL_SOCKET == 1 && SO_PEERCRED == 17 && SO_TYPE == 3 && SO_DOMAIN == 39 &&
               AF_UNIX == 1 && SOCK_STREAM == 1 && sizeof(socklen_t) == 4 &&
               sizeof(struct ucred) == 12 && offsetof(struct ucred, pid) == 0 &&
               offsetof(struct ucred, uid) == 4, "monitor peer credentials");
_Static_assert(sizeof(struct sigaction) == sizeof(uint64_t[19]) &&
               FITS(struct sigaction, 19) && offsetof(struct sigaction, sa_handler) == 0 &&
               SIG_DFL == (void (*)(int))0, "zero-default signal action");
_Static_assert(FITS(siginfo_t, 16) && offsetof(siginfo_t, si_pid) == 16 &&
               sizeof(((siginfo_t *)0)->si_pid) == 4, "waitid signal information");

_Static_assert(POSIX_SPAWN_SETPGROUP == 2 && POSIX_SPAWN_SETSIGDEF == 4 &&
               POSIX_SPAWN_SETSIGMASK == 8 && POSIX_SPAWN_SETSID == 0x80, "spawn flags");
_Static_assert(F_GETFD == 1 && F_GETFL == 3 && F_SETFL == 4 &&
               F_DUPFD_CLOEXEC == 1030 && O_NONBLOCK == 0x800, "descriptor flags");
_Static_assert(SIGKILL == 9 && SIGTERM == 15 && SIGCHLD == 17 && SIGSTOP == 19 &&
               PR_SET_CHILD_SUBREAPER == 36, "signals and subreaper");
_Static_assert(SYS_pidfd_open == 434 && sizeof(long) == 8, "pidfd_open syscall");
_Static_assert(P_ALL == 0 && P_PID == 1 && WNOHANG == 1 && WEXITED == 4 &&
               WNOWAIT == 0x01000000 && ESRCH == 3 && EINTR == 4 && ECHILD == 10,
               "wait flags and errno");

_Static_assert(SIGHUP == 1 && SIGINT == 2 && SIGQUIT == 3 && SIGUSR1 == 10 &&
               SIGCONT == 18 && SIGTSTP == 20 && SIGTTIN == 21 && SIGTTOU == 22 &&
               SIG_BLOCK == 0 && SIG_SETMASK == 2, "terminal guardian signals");
_Static_assert(WUNTRACED == 2 && TCIFLUSH == 0 && sizeof(struct timespec) == 16 &&
               offsetof(struct timespec, tv_sec) == 0 && offsetof(struct timespec, tv_nsec) == 8,
               "terminal guardian wait");

#define MATCH(function, signature) \
    _Static_assert(_Generic(&(function), signature: 1, default: 0), #function " ABI")

MATCH(posix_spawn, int (*)(pid_t *, const char *, const posix_spawn_file_actions_t *,
                            const posix_spawnattr_t *, char *const [], char *const []));
MATCH(posix_spawnattr_setpgroup, int (*)(posix_spawnattr_t *, pid_t));
MATCH(posix_spawnattr_init, int (*)(posix_spawnattr_t *));
MATCH(posix_spawnattr_destroy, int (*)(posix_spawnattr_t *));
MATCH(posix_spawnattr_setsigdefault, int (*)(posix_spawnattr_t *, const sigset_t *));
MATCH(posix_spawnattr_setsigmask, int (*)(posix_spawnattr_t *, const sigset_t *));
MATCH(posix_spawnattr_setflags, int (*)(posix_spawnattr_t *, short));
MATCH(posix_spawn_file_actions_init, int (*)(posix_spawn_file_actions_t *));
MATCH(posix_spawn_file_actions_destroy, int (*)(posix_spawn_file_actions_t *));
MATCH(posix_spawn_file_actions_addchdir_np, int (*)(posix_spawn_file_actions_t *, const char *));
MATCH(posix_spawn_file_actions_adddup2, int (*)(posix_spawn_file_actions_t *, int, int));
MATCH(posix_spawn_file_actions_addclosefrom_np, int (*)(posix_spawn_file_actions_t *, int));
MATCH(sigaction, int (*)(int, const struct sigaction *, struct sigaction *));
MATCH(waitid, int (*)(idtype_t, id_t, siginfo_t *, int));
_Static_assert(SIG_BLOCK == 0 && sizeof(sigset_t) == 128 &&
               sizeof(struct timespec) == 16 && offsetof(struct timespec, tv_nsec) == 8,
               "test TERM target ABI");
MATCH(sigprocmask, int (*)(int, const sigset_t *, sigset_t *));
_Static_assert(SFD_NONBLOCK == O_NONBLOCK && SFD_CLOEXEC == 0x80000 &&
               sizeof(struct signalfd_siginfo) == 128, "child notifications");
MATCH(signalfd, int (*)(int, const sigset_t *, int));
MATCH(sigtimedwait, int (*)(const sigset_t *, siginfo_t *, const struct timespec *));
MATCH(waitpid, pid_t (*)(pid_t, int *, int));
MATCH(fcntl, int (*)(int, int, ...));
MATCH(prctl, int (*)(int, ...));
MATCH(kill, int (*)(pid_t, int));
MATCH(syscall, long (*)(long, ...));
MATCH(getsockopt, int (*)(int, int, int, void *, socklen_t *));
MATCH(getppid, pid_t (*)(void));
MATCH(getpgrp, pid_t (*)(void));
MATCH(getsid, pid_t (*)(pid_t));
MATCH(tcgetpgrp, pid_t (*)(int));
_Static_assert(ENOTTY == 25 && ENXIO == 6, "Linux terminal errors");
MATCH(tcflush, int (*)(int, int));
MATCH(geteuid, uid_t (*)(void));
MATCH(fstatvfs, int (*)(int, struct statvfs *));
C
