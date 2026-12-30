#!/bin/sh
set -eu
if [ "$#" -eq 0 ]; then
    set -- "${CC:-cc}"
fi
"$@" -std=c11 -Wall -Wextra -Werror -fsyntax-only -x c - <<'C'
#define _DEFAULT_SOURCE
#include <fcntl.h>
#include <poll.h>
#include <stddef.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <unistd.h>

#if !defined(__GLIBC__) || !defined(__linux__) || !defined(__x86_64__) || !defined(__LP64__)
#error "expected Linux x86-64 LP64 glibc"
#endif

_Static_assert(sizeof(int) == 4 && sizeof(short) == 2 && sizeof(unsigned long) == 8, "C integer ABI");
_Static_assert(sizeof(nfds_t) == 8 && sizeof(struct pollfd) == 8 &&
               _Alignof(struct pollfd) == 4 && offsetof(struct pollfd, fd) == 0 &&
               offsetof(struct pollfd, events) == 4 && offsetof(struct pollfd, revents) == 6, "poll layout");
_Static_assert(POLLIN == 1 && POLLOUT == 4 && POLLERR == 8 && POLLHUP == 16 && POLLNVAL == 32, "poll events");
_Static_assert(_Generic(&poll, int (*)(struct pollfd *, nfds_t, int): 1, default: 0), "poll prototype");

_Static_assert(sizeof(tcflag_t) == 4 && sizeof(speed_t) == 4 && sizeof(cc_t) == 1, "termios types");
_Static_assert(sizeof(struct termios) == 60 && _Alignof(struct termios) == 4, "termios size");
_Static_assert(offsetof(struct termios, c_iflag) == 0 && offsetof(struct termios, c_oflag) == 4 &&
               offsetof(struct termios, c_cflag) == 8 && offsetof(struct termios, c_lflag) == 12 &&
               offsetof(struct termios, c_line) == 16 && offsetof(struct termios, c_cc) == 17 &&
               offsetof(struct termios, c_ispeed) == 52 && offsetof(struct termios, c_ospeed) == 56, "termios offsets");
_Static_assert(NCCS == 32 && VTIME == 5 && VMIN == 6 && TCSANOW == 0, "termios constants");
_Static_assert((IEXTEN | ECHONL | ECHO | ICANON | ISIG) == 0x804b, "raw local flags");

_Static_assert(sizeof(struct winsize) == 8 && _Alignof(struct winsize) == 2 &&
               offsetof(struct winsize, ws_row) == 0 && offsetof(struct winsize, ws_col) == 2 &&
               offsetof(struct winsize, ws_xpixel) == 4 && offsetof(struct winsize, ws_ypixel) == 6, "winsize layout");
_Static_assert(TIOCGWINSZ == 0x5413UL && F_DUPFD_CLOEXEC == 1030, "ioctl and fcntl requests");
_Static_assert(FIONREAD == 0x541b && sizeof(int) == 4, "pipe byte count");
_Static_assert(_Generic(&ioctl, int (*)(int, unsigned long, ...): 1, default: 0), "ioctl prototype");
_Static_assert(_Generic(&fcntl, int (*)(int, int, ...): 1, default: 0), "fcntl prototype");
_Static_assert(_Generic(&isatty, int (*)(int): 1, default: 0), "isatty prototype");
_Static_assert(_Generic(&tcgetattr, int (*)(int, struct termios *): 1, default: 0), "tcgetattr prototype");
_Static_assert(_Generic(&tcsetattr, int (*)(int, int, const struct termios *): 1, default: 0), "tcsetattr prototype");
_Static_assert(_Generic(&cfmakeraw, void (*)(struct termios *): 1, default: 0), "cfmakeraw prototype");
C
