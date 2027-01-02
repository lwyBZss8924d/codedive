import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { env as host } from "node:process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { primeReference, scenarios, score as scoreObservations } from "../c01-scorer/score";
import { TerminalScreen } from "./pty";
import { fresh, freezeCatalog, runBenchmark, runTrial, type Config } from "./runner";

const root = mkdtempSync(join(tmpdir(), "c01-test-"));
const sentinels: string[] = [];
let checkAfter = 0;
function watchForSurvivor(path: string) {
  sentinels.push(path);
  checkAfter = Bun.nanoseconds() + 1_000_000_000;
}
afterAll(async () => {
  try {
    // Leave the sentinels armed during later trials, including in filtered runs.
    const remaining = checkAfter - Bun.nanoseconds();
    if (remaining > 0) await Bun.sleep(Math.ceil(remaining / 1e6));
    for (const path of sentinels) expect(existsSync(path)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
const bundle = join(root, "models.bundled.json");
const fixtures = join(root, "medium");
const mock = join(root, "mock");
const output = join(root, "observations.json");
const report = join(root, "report.json");
const configPath = join(root, "manifest.json");
const runner = join(import.meta.dir, "cli.ts");
const scorer = join(import.meta.dir, "../c01-scorer/cli.ts");
for (const dir of ["prime", "codedive", "project/src"]) mkdirSync(join(fixtures, dir), { recursive: true });
writeFileSync(join(fixtures, "project/src/path.txt"), "fixture");
// Even a real filename can coincide with the edited prompt.
for (const name of ["README.md", "pre@vious question", "pre@_vious question", "pre@█vious question"])
  writeFileSync(join(fixtures, "project", name), "fixture");
writeFileSync(bundle, brotliDecompressSync(Buffer.from(catalogFixture(), "base64")));

// Compile once so the 1,848 real launches measure a small client without interpreter startup.
const source = String.raw`#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <signal.h>
#include <sys/wait.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#define SHA256 CC_SHA256
#else
#include <openssl/sha.h>
#endif

static const char *fault, *scenario;
static struct sockaddr_un addr = { .sun_family = AF_UNIX };
static int delay;
#define IS(s) (!strcmp(scenario, s))
#define FAULT(s) (!strcmp(fault, s))
#define BEGIN "\033[?2026h"
#define END "\033[?2026l"
#define CLEAR "\033[2J\033[H"

static void frame(const char *text) {
    printf("%s" CLEAR "%s%s", FAULT("plain") ? "" : BEGIN, text, FAULT("plain") ? "" : END);
}

static void expect_keys(const char *keys) {
    while (*keys) assert(getchar() == *keys++);
}

static int connect_client(int *job) {
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    assert(fd >= 0);
    while (connect(fd, (void *)&addr, sizeof addr) != 0) usleep(200);
    assert(read(fd, job, sizeof *job) == sizeof *job);
    return fd;
}

// Keep the descriptor and peer intact, but prove that the shut direction is unusable.
static void shutdown_client(int fd) {
    int how = strstr(fault, "rdwr") ? SHUT_RDWR : strstr(fault, "rd") ? SHUT_RD : SHUT_WR;
    signal(SIGPIPE, SIG_IGN);
    assert(shutdown(fd, how) == 0);
    char byte;
    if (how != SHUT_WR) assert(read(fd, &byte, 1) == 0);
    if (how != SHUT_RD) assert(write(fd, "x", 1) == -1 && errno == EPIPE);
}

static int transfer_fd(int link, int fd) {
    char byte = 0;
    struct iovec data = { &byte, 1 };
    union { struct cmsghdr align; char buf[CMSG_SPACE(sizeof fd)]; } control = {0};
    struct msghdr msg = { .msg_iov = &data, .msg_iovlen = 1, .msg_control = control.buf, .msg_controllen = sizeof control.buf };
    if (fd >= 0) {
        struct cmsghdr *header = CMSG_FIRSTHDR(&msg);
        header->cmsg_level = SOL_SOCKET;
        header->cmsg_type = SCM_RIGHTS;
        header->cmsg_len = CMSG_LEN(sizeof fd);
        memcpy(CMSG_DATA(header), &fd, sizeof fd);
        assert(sendmsg(link, &msg, 0) == 1);
    } else {
        assert(recvmsg(link, &msg, 0) == 1);
        assert(CMSG_FIRSTHDR(&msg) && CMSG_FIRSTHDR(&msg)->cmsg_type == SCM_RIGHTS);
        memcpy(&fd, CMSG_DATA(CMSG_FIRSTHDR(&msg)), sizeof fd);
    }
    return fd;
}

static int replace_persistent(int stable, int queue[2], int *job) {
    assert(close(stable) == 0);
    // Return the other original pair, or open a completely new one.
    return FAULT("alternate") ? transfer_fd(queue[1], -1) : connect_client(job);
}

// Pass client zero's live daemon socket to a second PTY over a private local socket.
static void share_connection(int fd) {
    struct sockaddr_un relay = { .sun_family = AF_UNIX, .sun_path = "relay" };
    int link = socket(AF_UNIX, SOCK_STREAM, 0);
    assert(link >= 0);
    if (fd >= 0) {
        assert(bind(link, (void *)&relay, sizeof relay) == 0 && listen(link, 1) == 0);
        int other = accept(link, NULL, NULL);
        assert(other >= 0);
        transfer_fd(other, fd);
        close(other);
    } else {
        while (connect(link, (void *)&relay, sizeof relay)) usleep(200);
        transfer_fd(link, -1);
    }
    close(link);
}

static void cpu_worker(int detached) {
    int done[2];
    assert(pipe(done) == 0);
    pid_t pid = fork();
    assert(pid >= 0);
    if (!pid) {
        if (detached) assert(setsid() >= 0);
        clock_t start = clock();
        while (clock() - start < CLOCKS_PER_SEC / 2) {}
        if (detached) {
            assert(write(done[1], "!", 1) == 1);
            pause();
        }
        _exit(0);
    }
    close(done[1]);
    char byte;
    if (detached) assert(read(done[0], &byte, 1) == 1);
    else assert(waitpid(pid, NULL, 0) == pid);
    close(done[0]);
}

static void orphan(const char *sentinel) {
    pid_t launcher = fork();
    assert(launcher >= 0);
    if (!launcher) {
        pid_t worker = fork();
        assert(worker >= 0);
        if (worker) _exit(0);
        assert(setsid() >= 0);
        usleep(750000);
        FILE *marker = fopen(sentinel, "w");
        assert(marker);
        fclose(marker);
        _exit(0);
    }
    assert(waitpid(launcher, NULL, 0) == launcher);
}

static int start_job(int listener) {
    int pid = fork();
    assert(pid >= 0);
    if (!pid) {
        close(listener);
        execlp("sleep", "sleep", "777", NULL);
        _exit(10);
    }
    return pid;
}

static void daemon_loop(const char *sentinel) {
    assert(chdir(getenv("C01_STATE")) == 0);
    const char *cache = "models/provider-model-catalog.v1.json";
    static unsigned char bytes[1000000], digest[32];
    FILE *input = fopen(cache, "rb");
    assert(input);
    size_t n = fread(bytes, 1, sizeof bytes, input);
    assert(feof(input) && n < sizeof bytes && strstr((char *)bytes, "\"scope\":\"public\""));
    assert(strstr((char *)bytes, "\"fetchedAt\":") && strstr((char *)bytes, "\"models\":["));
    fclose(input);
    assert(SHA256(bytes, n, digest));
    if (FAULT("refresh") || FAULT("drift")) {
        FILE *out = fopen(cache, "wb");
        assert(out);
        if (FAULT("refresh")) assert(fwrite(bytes, 1, n, out) == n);
        else fputs("{}", out);
        assert(fclose(out) == 0);
    }
    if (FAULT("missing")) assert(unlink(cache) == 0);
    if (!FAULT("unproved")) {
        FILE *out = fopen("catalog-use.json", "w");
        assert(out);
        fprintf(out, "{\"cache_hit\":true,\"refresh_or_fallback\":%s,\"snapshot_sha256\":\"",
                FAULT("fallback") ? "true" : "false");
        for (int i = 0; i < 32; i++) fprintf(out, "%02x", digest[i]);
        fputs("\"}", out);
        assert(fclose(out) == 0);
    }
    int listener = socket(AF_UNIX, SOCK_STREAM, 0);
    assert(bind(listener, (void *)&addr, sizeof addr) == 0 && listen(listener, 8) == 0);
    if (FAULT("unrelated")) {
        int self = socket(AF_UNIX, SOCK_STREAM, 0);
        assert(connect(self, (void *)&addr, sizeof addr) == 0);
        assert(accept(listener, NULL, NULL) >= 0);
        FILE *ready = fopen("self-connected", "w");
        assert(ready);
        fclose(ready);
        pause();
    }
    int job = getpid();
    if (IS("reconnect") && !FAULT("static") && !FAULT("command")) job = start_job(listener);
    for (int i = 0; ; i++) {
        int fd = accept(listener, NULL, NULL);
        assert(fd >= 0);
        // Retain each connection in the daemon, without leaking it to the job.
        assert(fcntl(fd, F_SETFD, FD_CLOEXEC) == 0);
        if (i && FAULT("lost")) job = -1;
        if (i && FAULT("replace")) {
            assert(kill(job, SIGKILL) == 0 && waitpid(job, NULL, 0) == job);
            start_job(listener);
        }
        if (FAULT("server-shutdown")) assert(shutdown(fd, SHUT_RD) == 0);
        assert(write(fd, &job, sizeof job) == sizeof job);
        if (IS("cold") && (FAULT("crash") || FAULT("instant"))) {
            usleep(900000);
            FILE *marker = fopen(sentinel, "w");
            assert(marker);
            fclose(marker);
            _exit(0);
        }
        if (!i && FAULT("command")) {
            char byte;
            assert(read(fd, &byte, 1) == 1);
            start_job(listener);
        }
    }
}

int main(int argc, char **argv) {
    delay = atoi(argv[1]);
    fault = argv[2];
    scenario = getenv("C01_SCENARIO");
    if (FAULT("cwd")) {
        char path[4096], expected[8192], actual[8192];
        assert(getcwd(path, sizeof path));
        snprintf(expected, sizeof expected, "{\"type\":\"session\",\"version\":3,\"cwd\":\"%s\"}\n", path);
        snprintf(path, sizeof path, "%s/cwd.jsonl", getenv("C01_STATE"));
        FILE *input = fopen(path, "rb");
        assert(input && fgets(actual, sizeof actual, input));
        assert(!strcmp(actual, expected) && fgetc(input) == EOF);
        fclose(input);
    }
    // Leave room for PTY scheduling on two CPUs while keeping warm actions shorter than cold startup.
    if (!IS("cold") && delay > 32000) delay = 32000;
    assert(strlen(getenv("C01_SOCKET")) < sizeof addr.sun_path);
    strcpy(addr.sun_path, getenv("C01_SOCKET"));
    if (!getenv("C01_CLIENT")) daemon_loop(argv[3]);
    int client = atoi(getenv("C01_CLIENT"));
    struct winsize size;
    struct termios tty;
    assert(ioctl(1, TIOCGWINSZ, &size) == 0 && size.ws_col == 120 && size.ws_row == 36);
    assert(tcgetattr(0, &tty) == 0);
    cfmakeraw(&tty);
    assert(tcsetattr(0, TCSANOW, &tty) == 0);
    setbuf(stdout, NULL);
    if (IS("cold")) {
        assert(access(addr.sun_path, F_OK) != 0);
        pid_t pid = fork();
        assert(pid >= 0);
        if (!pid) {
            assert(setsid() >= 0);
            daemon_loop(argv[3]);
        }
        frame("▗▄▄█▀");
    }
    int fd = -1, job;
    int target = !IS("throughput") || client == 2;
    int late = target && FAULT("late-attach");
    int replace = target && (FAULT("reconnect-replace") || FAULT("replace-at-25"));
    if (FAULT("unrelated")) {
        int pair[2];
        assert(socketpair(AF_UNIX, SOCK_STREAM, 0, pair) == 0);
        assert(chdir(getenv("C01_STATE")) == 0);
        while (access("self-connected", F_OK) != 0) usleep(200);
        frame("0 (0%)");
        pause();
    }
    if (FAULT("cached") && client) {
        FILE *saved = fopen("cached-job", "r");
        assert(saved && fscanf(saved, "%d", &job) == 1);
        fclose(saved);
    } else if (late || FAULT("offline") || ((FAULT("one-offline") || FAULT("shared")) && client == 2)) {
        job = -1;
    } else {
        fd = connect_client(&job);
        if (FAULT("cached")) {
            FILE *saved = fopen("cached-job", "w");
            assert(saved);
            fprintf(saved, "%d", job);
            fclose(saved);
        }
    }
    if ((FAULT("shared") || FAULT("shared-extra")) && (client == 0 || client == 2))
        share_connection(client == 0 ? fd : -1);
    int dual = FAULT("dual") || FAULT("dual-reverse") || FAULT("dual-replace");
    int handoff = FAULT("first-left");
    int alternate = target && FAULT("alternate");
    int stable = -1, queue[2] = {-1, -1};
    if (dual || alternate) {
        stable = connect_client(&job);
        assert(fd < stable);
        if (FAULT("dual-reverse")) {
            int tmp = fd;
            fd = stable;
            stable = tmp;
        }
    }
    if (FAULT("dead")) {
        assert(kill(job, SIGKILL) == 0 && waitpid(job, NULL, 0) == job);
        assert(access(addr.sun_path, F_OK) == 0);
    }
    if (FAULT("crash")) { usleep(300000); return 9; }
    if (FAULT("instant")) return 9;
    if (FAULT("disconnected")) close(fd);
    int shutdown_test = target && !strncmp(fault, "shutdown-", 9);
    if (shutdown_test && (IS("cold") || (IS("reconnect") && client) ||
                          (IS("throughput") && !strstr(fault, "-first")))) shutdown_client(fd);
    assert(access("src/path.txt", R_OK) == 0);
    char text[200];
    const char *ready = "0 (0%)";
    if (FAULT("initial") || FAULT("intruder")) ready = "[session:initial][tail:initial]0 (0%)";
    if (FAULT("mismatch")) ready = "[session:a][tail:b]0 (0%)";
    if (FAULT("multiple")) ready = "[session:a][tail:a][tail:a]0 (0%)";
    if (FAULT("prefilled")) ready = "[session:c01-000][tail:c01-000]0 (0%)";
    if (IS("reconnect")) {
        if (client && delay) usleep(delay);
        snprintf(text, sizeof text, "%s[session:reconnect][event:1]%s[job:%d:running][tail:reconnect]ready>",
            FAULT("extra") ? "[session:other]" : "", FAULT("duplicate") ? "[event:1]" : "", job);
        if (client && FAULT("vanished")) {
            frame("[session:reconnect][tail:reconnect]");
            snprintf(text, sizeof text, "[event:1][job:%d:running]ready>", job);
        }
        if ((!client && FAULT("before-detach")) ||
            (client && (FAULT("duplicate-paint") || FAULT("added-event") || FAULT("transient") || FAULT("drift-paint")))) {
            printf(BEGIN CLEAR "%s" END BEGIN "\033[2;1H[event:%d]" END "%s", text,
                   FAULT("added-event") || FAULT("drift-paint") ? 2 : 1,
                   FAULT("transient") || FAULT("drift-paint") ? BEGIN "\033[2K" END : "");
        } else if (FAULT("static") || FAULT("command")) {
            frame("\033[30;1H[session:reconnect][event:1][job:build:running][tail:reconnect]");
            fputs(BEGIN "\033[34;1Hready>" END, stdout);
        } else frame(text);
        if (client && FAULT("exit12")) return 12;
        if (client && FAULT("repeat")) frame(text);
        if (!client && FAULT("command")) {
            expect_keys("!sleep 777\r");
            fputs(BEGIN "\033[30;1H\033[2K\033[28;1H[session:reconnect][event:1][job:build:running][tail:reconnect]"
                  "\033[35;1H!sleep 777" END BEGIN "\033[36;1Hrunning" END, stdout);
            assert(write(fd, "!", 1) == 1);
        }
        if (FAULT("appended")) fputs(BEGIN "\033[2;1H[tail:reconnect]" END, stdout);
        if (FAULT("foreign")) fputs(BEGIN "\033[2;1H[session:other]" END, stdout);
        if (!client) { expect_keys("\004"); return 0; }
    } else if (IS("cold")) {
        if (delay) usleep(delay);
        frame(ready);
    } else if (IS("tui")) {
        if (FAULT("echo-underscore")) frame("0 (0%)\033[2;1H› pre_vious question");
        else if (FAULT("old-file")) frame("0 (0%)\033[2;1H› README.md");
        else if (!strncmp(fault, "echo-up", 7)) frame("0 (0%)\033[3;1H› previous question");
        else if (FAULT("previous") || FAULT("previous-near") || !strncmp(fault, "echo", 4) ||
                 FAULT("menu-displaced") || FAULT("menu-ascii") || FAULT("menu-src"))
            frame("0 (0%)\033[2;1H› previous question");
        else if (FAULT("bare-prompt")) frame("0 (0%)\033[2;1H>");
        else if (FAULT("menu-after-prompt") || FAULT("menu-displaced-bare") || FAULT("menu-file-at") ||
                 FAULT("bare-at") || FAULT("bare-cursor"))
            frame("0 (0%)\033[2;1H›");
        else if (FAULT("bare") || FAULT("unrelated-highlight") || FAULT("highlight"))
            frame("0 (0%)\033[2;1Hsrc/");
        else frame(FAULT("stale") || FAULT("deselect") ? "0 (0%)\033[2;1H> src/" : ready);
        expect_keys("@");
        if (shutdown_test) shutdown_client(fd);
        if (dual) {
            close(fd);
            fd = connect_client(&job);
        }
        if (replace) close(fd);
        if (late || replace) fd = connect_client(&job);
        if (FAULT("orphan")) orphan(argv[3]);
        if (FAULT("reaped") || FAULT("detached")) cpu_worker(FAULT("detached"));
        if (FAULT("allocation")) assert(rename(argv[3], argv[4]) == 0);
        if (!FAULT("plain")) fputs(BEGIN, stdout);
        if (FAULT("stale")) fputs("\033[36;1Hclock", stdout);
        else if (FAULT("bare")) fputs("\033[36;1H› @", stdout);
        else if (FAULT("unrelated-highlight")) fputs("\033[3;1H› docs/", stdout);
        else if (FAULT("deselect")) fputs(CLEAR "› docs/\r\nsrc/", stdout);
        else if (FAULT("previous")) fputs("\033[33;1Hsrc/\033[36;1H>  @", stdout);
        else if (FAULT("previous-near")) fputs("\033[3;1Hsrc/\033[4;1H>  @", stdout);
        else if (FAULT("echo")) fputs("@\033[3;1Hsrc/", stdout);
        else if (FAULT("echo-cursor")) fputs(" @ _\033[3;1Hsrc/", stdout);
        else if (FAULT("echo-middle")) fputs("\033[2;1H› previous@ question\033[3;1Hsrc/", stdout);
        else if (FAULT("echo-decorated")) fputs("\033[2;1H› previous@_ question\033[3;1Hsrc/", stdout);
        else if (FAULT("echo-hidden")) fputs("\033[2;1H› previous_ question\033[3;1Hsrc/", stdout);
        else if (FAULT("echo-down") || FAULT("echo-underscore")) fputs("\033[2;1H\033[Lsrc/\033[3;6H\033[@@", stdout);
        else if (FAULT("echo-up")) fputs("\033[2;1H\033[M\033[2;6H\033[@@\033[3;1Hsrc/", stdout);
        else if (FAULT("echo-up-cursor")) fputs("\033[2;1H\033[M\033[2;6H\033[2@@_\033[3;1Hsrc/", stdout);
        else if (FAULT("echo-before-insert")) fputs("\033[2;6H\033[2@@_\033[2;1H\033[Lsrc/", stdout);
        else if (FAULT("echo-scroll")) fputs("\033[36;1H\n\033[1;6H\033[2@@█\033[2;1Hsrc/", stdout);
        else if (FAULT("bare-at")) fputs("\033[2;1H\033[Lsrc/\033[3;3H@", stdout);
        else if (FAULT("bare-cursor")) fputs("\033[2;1H\033[Lsrc/\033[3;3H@_", stdout);
        else if (FAULT("old-file")) fputs("\033[2;1H\033[Lsrc/", stdout);
        else if (FAULT("unlisted")) fputs("\033[2;1H› absent.md\033[3;1Hsrc/", stdout);
        else if (FAULT("bare-prompt")) fputs(" draft @ _\033[3;1Hsrc/", stdout);
        else if (FAULT("trailing-at")) fputs("\033[2;1H> draft@\033[3;1Hsrc/", stdout);
        else if (FAULT("distant")) fputs("\033[2;1H› README.md\033[33;1Hsrc/\033[34;1H› @", stdout);
        else if (FAULT("menu") || FAULT("menu-after-prompt")) fputs("\033[25;1H› README.md\033[26;1Hsrc/", stdout);
        else if (FAULT("menu-displaced")) fputs("\033[2;1H\033[3L› README.md\033[3;1Hsrc/\033[5;11H\033[@@", stdout);
        else if (FAULT("menu-displaced-bare")) fputs("\033[2;1H\033[3L› README.md\033[3;1Hsrc/\033[5;3H@_", stdout);
        else if (FAULT("menu-ascii")) fputs(CLEAR "\033[2;1H> README.md\033[3;1Hsrc/", stdout);
        else if (FAULT("menu-src")) fputs("\033[2;1H\033[3L› src/\033[3;1HREADME.md", stdout);
        else if (FAULT("menu-file-at")) fputs("\033[2;1H\033[3L› pre@vious question\033[3;1Hsrc/\033[5;3H@", stdout);
        else if (FAULT("highlight")) fputs("\033[2;1H› src/", stdout);
        else fputs(CLEAR "\033[2;1H> src/\033[36;1HEnter", stdout);
        if (FAULT("erased")) fputs("\033[2;3H\033[4X", stdout);
        if (FAULT("timeout")) pause();
        if (delay) usleep(delay);
        if (!FAULT("plain")) fputs(END, stdout);
        if (FAULT("stale") || FAULT("erased") || FAULT("bare") || FAULT("unrelated-highlight") || FAULT("deselect")) {
            // Wait for the terminal to consume the invalid frame before closing the PTY.
            fputs("\033[?u", stdout);
            expect_keys("\033[?7u\033[?62;c");
            return 0;
        }
    } else {
        if (IS("switch")) frame(FAULT("warm-switch") ? "live source ready> corpus switch marker a 2a" :
                                FAULT("initial") ? "[session:switch-a][tail:switch-a]corpus switch marker a 2a" :
                                                    "corpus switch marker a 2a");
        else frame(ready);
        for (int i = 0; i < 25; i++) {
            expect_keys("\033[D");
            if (handoff) {
                // Left closes the current chat. The first Left also creates the persistent roster.
                assert(close(fd) == 0);
                if (!i) stable = connect_client(&job);
            }
            if (alternate && i == (IS("switch") ? 0 : 1)) {
                // Keep B alive in the socket queue, outside this client's descriptor table.
                assert(socketpair(AF_UNIX, SOCK_STREAM, 0, queue) == 0);
                transfer_fd(queue[0], fd);
                close(fd);
            }
            if (i == 13 && target && (alternate || FAULT("dual-replace")))
                stable = replace_persistent(stable, queue, &job);
            if (IS("switch") && late) fd = connect_client(&job);
            if (IS("throughput") && replace && i == (FAULT("replace-at-25") ? 24 : 0)) close(fd);
            if (FAULT("cross-input") && i == 24) fputs(CLEAR "[session:wrong][tail:wrong]" END, stdout);
            if (FAULT("overprint") && i) printf(BEGIN "%s" CLEAR "%sInactive (102)" END, text, text);
            else if (FAULT("intruder")) frame("[session:other][tail:other]Inactive (102)");
            else if (FAULT("initial") && IS("throughput")) {
                if (i) printf(BEGIN CLEAR "\033[5;1H%s\033[36;1HInactive (102)" END, text);
                else frame("[session:initial][tail:initial]Inactive (102)");
            } else if (FAULT("sticky") && i) fputs(BEGIN "\033[36;1Hnavigate" END, stdout);
            else frame(FAULT("sticky") ? "navigate" : "Inactive (102)");
            if (FAULT("sticky")) expect_keys("\025");
            if (IS("switch")) {
                expect_keys("target zqmark");
                frame("switch target zqmark");
                expect_keys("\r");
                if (shutdown_test) shutdown_client(fd);
                if (dual) close(fd);
                if (dual || handoff) fd = connect_client(&job);
                if (alternate || FAULT("dual-replace")) stable = replace_persistent(stable, queue, &job);
                if (replace) {
                    close(fd);
                    fd = connect_client(&job);
                }
                if (delay) usleep(delay);
                if (FAULT("initial")) frame("[session:switch-b][tail:switch-b]corpus switch marker b 2a");
                else frame(FAULT("switch") ? "corpus switch marker b 2aa" : "\033[10;1Hcorpus switch marker b 2a\033[36;1HLeft");
                break;
            }
            int id = 25 * client + i;
            snprintf(text, sizeof text, "session c01-%03d", id);
            expect_keys(text + 8);
            if (FAULT("sticky") && i) printf(BEGIN "\033[35;1H%s" END, text);
            else frame(text);
            expect_keys("\r");
            if (!i && shutdown_test && strstr(fault, "-first")) shutdown_client(fd);
            int rotate = dual || (target && !i && FAULT("replace-at-1"));
            if (rotate) close(fd);
            if (rotate || handoff) fd = connect_client(&job);
            if (FAULT("sticky") && i) fputs(BEGIN "\033[36;1Hloading" END, stdout);
            if (delay) usleep(delay / 25);
            int exiting = FAULT("exit25") || FAULT("exit0");
            int drop = FAULT("drop-after-25") || FAULT("replace-after-25");
            if (i == 24 && FAULT("offline-25")) {
                if (client == 2) close(fd);
                if (client == 3) pause(); // The per-client check must fail before the shared endpoint.
            }
            if (i == 24 && (late || replace)) fd = connect_client(&job);
            if (i == 24 && client == 3 && (FAULT("late") || exiting || drop)) {
                while (access("released", F_OK) != 0) usleep(1000);
                if (exiting) usleep(160000);
            }
            snprintf(text, sizeof text, "[session:c01-%03d][tail:c01-%03d]", FAULT("wrong") && id == 27 ? 0 : id, id);
            if (FAULT("header")) {
                printf(BEGIN CLEAR "\033[8;1H%s" END BEGIN "\033[1;1Hsession c01-%03d  $0.00\033[8;1H%s" END, text, id, text);
            } else if ((FAULT("slow-header") || FAULT("slow-duplicate")) && (i == 0 || i == 24)) {
                printf(BEGIN CLEAR "\033[8;1H%s" END BEGIN "%s\033[8;1H%s", text,
                       FAULT("slow-header") ? "\033[1;1Hsession header" : "", text);
                usleep(20000);
                fputs(END, stdout);
            } else if (FAULT("cross-input") && i == 23) printf(BEGIN CLEAR "%s" END BEGIN, text);
            else frame(text);
            if (FAULT("sticky")) fputs(BEGIN "\033[36;1Hclock" END, stdout);
            if (i == 24 && client == 2 && drop) {
                usleep(20000);
                close(fd);
                if (FAULT("replace-after-25")) fd = connect_client(&job);
                FILE *release = fopen("released", "w");
                assert(release);
                fclose(release);
            }
            if (FAULT("exit24") && i == 23 && !client) return 9;
            if (i == 24 && !client) {
                if (FAULT("appended")) fputs(BEGIN "\033[2;1H[tail:c01-024]" END, stdout);
                if (FAULT("unfinished")) fputs(BEGIN "\033[2;1H[tail:other]", stdout);
                if (FAULT("open-key")) fputs(BEGIN "\033[1;14H999\033[1;28H999", stdout);
                if (FAULT("open-erase")) fputs(BEGIN "\033[1;18H\033[14X", stdout);
                if (FAULT("cursor-dup"))
                    fputs(BEGIN "\033[1;10Hc01-024]\033[1;1H[session:\033[1;24Hc01-024]\033[1;18H[tail:" END, stdout);
                if (FAULT("hidden")) fputs(BEGIN "\033[2;7Hother]\033[2;1H[tail:\033[2K" END, stdout);
                if (FAULT("mask-key")) printf(BEGIN "\033[1;14H999\033[H\033[X" CLEAR "%s\033[36;1Hclock" END, text);
                if (FAULT("mask-printable")) printf(BEGIN "\033[1;28H999\033[1;18HX" CLEAR "%s\033[36;1Hclock" END, text);
                if (FAULT("mask-ich")) printf(BEGIN "\033[1;28H999\033[1;19H\033[@" CLEAR "%s\033[36;1Hclock" END, text);
                if (FAULT("clock-dup")) fputs(BEGIN "\033[36;1Hclock" END BEGIN "\033[1;14H024" END, stdout);
                if (FAULT("late") || exiting) usleep(20000);
                if (FAULT("double")) frame(text);
                if (FAULT("split")) frame("[session:\033[1;10Hc01-024][tail:\033[1;24Hc01-024]");
                if (FAULT("late") || FAULT("final")) frame("[session:wrong][tail:wrong]");
                if (FAULT("late") || exiting) {
                    FILE *release = fopen("released", "w");
                    assert(release);
                    fclose(release);
                    if (exiting) return FAULT("exit25") ? 9 : 0;
                }
            }
        }
    }
    pause();
    return 0;
}
`;
const compile = Bun.spawnSync(["cc", "-x", "c", "-", "-o", mock, ...(process.platform === "linux" ? ["-lcrypto"] : [])],
  { stdin: Buffer.from(source), stderr: "inherit" });
if (compile.exitCode !== 0) throw Error("could not build the PTY test client");
console.log("Mock PTY client SHA-256", new Bun.CryptoHasher("sha256").update(readFileSync(mock)).digest("hex"));

function client(delayUs: number, fault = "none") {
  return { command: [mock, String(delayUs), fault] };
}

function config(prime = client(0), codedive = client(0)): Config {
  return {
    environment_id: "mock-pty", seed: 42, fixtures, bundle,
    codedive_source_sha: "2".repeat(40), prime_release_sha256: primeReference.releaseSha256,
    functional_parity_passed: true,
    prime, codedive,
  };
}

test("fresh copies of both arms share one canonical project path without rewriting fixture bytes", async () => {
  const parent = realpathSync(mkdtempSync(join(root, "private-")));
  const trial = join(parent, "trial"), project = join(trial, "project");
  const candidate = { ...config(), trial_parent: parent };
  const bytes = JSON.stringify({ type: "session", version: 3, cwd: project }) + "\n";
  for (const arm of ["prime", "codedive"] as const) {
    const input = join(fixtures, arm, "cwd.jsonl");
    writeFileSync(input, bytes, { flag: "wx" });
    try {
      const row = await runTrial(candidate, arm, client(0, "cwd"), "tui", Bun.nanoseconds(), 3000);
      if (row.status !== "pass") console.error("Canonical trial", JSON.stringify({ arm, parent, row }));
      expect(row.status).toBe("pass");
      expect(row).toMatchObject({ issues: [], surviving_processes: 0 });
      expect(existsSync(trial)).toBe(false);
      expect(readFileSync(input, "utf8")).toBe(bytes);
    } finally { rmSync(input); }
  }
}, 10000);

test("a deep private trial path still has a live owned daemon socket", async () => {
  const parent = realpathSync(mkdtempSync(join(root, "界".repeat(36))));
  const row = await runTrial({ ...config(), trial_parent: parent }, "prime", client(0), "tui", Bun.nanoseconds(), 3000);
  expect(row).toMatchObject({ status: "pass", issues: [], catalog_cache_hit: true, surviving_processes: 0 });
  expect(existsSync(join(parent, "trial"))).toBe(false);
});

test("decline an occupied, indirect or shared trial path without deleting its contents", async () => {
  const parent = realpathSync(mkdtempSync(join(root, "occupied-")));
  const alias = join(root, "alias");
  symlinkSync(parent, alias);
  const trial = join(parent, "trial");
  mkdirSync(trial);
  writeFileSync(join(trial, "sentinel"), "preserve");
  async function rejects(path: string) {
    const row = await runTrial({ ...config(), trial_parent: path }, "prime", client(0), "cold", Bun.nanoseconds(), 3000);
    expect(row.issues).toEqual(["temporary directory allocation failed"]);
  }
  await rejects(parent);
  expect(readFileSync(join(trial, "sentinel"), "utf8")).toBe("preserve");
  rmSync(trial, { recursive: true });
  await rejects(alias);
  await rejects(parent + "/.");
  chmodSync(parent, 0o755);
  await rejects(parent);
  chmodSync(parent, 0o700);
  expect(existsSync(trial)).toBe(false);
});

test("a transcript preview alone cannot satisfy a configured live switch prompt", async () => {
  const adapter = { ...client(0), switchReady: "live source ready>" };
  const row = await runTrial(config(), "codedive", adapter, "switch", Bun.nanoseconds(), 650);
  expect(row.status).toBe("timeout");
  expect(row.issues).toContain("timeout");
  expect(row.surviving_processes).toBe(0);
  const warm = { ...client(0, "warm-switch"), switchReady: adapter.switchReady };
  expect((await runTrial(config(), "codedive", warm, "switch", Bun.nanoseconds(), 3000)).status).toBe("pass");
});

function observer() {
  const frames: string[] = [], replies: string[] = [];
  const screen = new TerminalScreen(text => frames.push(text));
  const write = (text: string) => screen.write(Buffer.from(text), answer => replies.push(answer));
  function paint(text: string) {
    const count = frames.length;
    write("\x1b[?2026h" + text + "\x1b[?2026l");
    expect(frames.length).toBe(count + 1);
    return frames[count].split("\n");
  }
  return { frames, replies, screen, write, paint };
}

test("screen preserves exactly 36 rows across byte-split cursor positions and incremental frames", () => {
  const { frames, screen, paint } = observer();
  const bytes = Buffer.from("\x1b[?2026h\x1b[2;1H> src/\x1b[36;1HEnter\x1b[?2026l");
  for (const byte of bytes) screen.write(Uint8Array.of(byte));
  expect(frames).toHaveLength(1);
  const lines = frames[0].split("\n");
  expect(lines).toHaveLength(36);
  expect(lines[1]).toBe("> src/");
  expect(lines[35]).toBe("Enter");
  expect(frames[0]).not.toContain("src/Enter");

  const next = paint("\x1b[10;1fcorpus switch marker b 2a\x1b[36;1HLeft\x1b[K");
  expect(next[1]).toBe("> src/");
  expect(next[9]).toBe("corpus switch marker b 2a");
  expect(next[35]).toBe("Left");
  expect(frames[1]).not.toContain("2aLeft");
  expect(paint("\x1b[10;25Hf")[9]).toBe("corpus switch marker b 2f");
});

test("screen clamps cursor addresses and applies relative moves with one-based defaults", () => {
  const { paint } = observer();
  const lines = paint("\x1b[Habc\x1b[DZ\x1b[2C!\x1b[2BX\x1b[AY\x1b[G2\x1b[3d3\x1b[1G1\x1b[2E5\x1b[F4");
  expect(lines.slice(0, 5)).toEqual(["abZ  !", "2      Y", "13    X", "4", "5"]);
  expect(paint("\x1b[99;999H!\x1b[36;1H|")[35]).toBe("|" + " ".repeat(118) + "!");
  expect(paint("\x1b[999A\x1b[999D0\x1b[;3fX")[0]).toBe("0bX  !");
  expect(paint("\x1b[0;0H#")[0]).toBe("#bX  !");
});

test("screen decodes split UTF-8 cells, controls, wrapping and scrolling", () => {
  const { screen, frames, paint } = observer();
  for (const byte of Buffer.from("\x1b[?2026h>界e\u0301\t!\b?\rX\nY\x1b[2;1H|\x1b[?2026l"))
    screen.write(Uint8Array.of(byte));
  expect(frames[0].split("\n").slice(0, 2)).toEqual(["X界e\u0301    ?", "|Y"]);
  expect(paint("\x1b[1;3H!")[0]).toBe("X !e\u0301    ?");
  const wrapped = paint("\x1b[36;120Hab");
  expect(wrapped[34]).toBe("a");
  expect(wrapped[35]).toBe("b");
  expect(paint("\x1b[120Gx\x1b[?7lyz")[35]).toBe("b" + " ".repeat(118) + "z");
});

test("screen erases line and display ranges inclusively and restores the primary grid", () => {
  const { paint } = observer();
  expect(paint("ABCDE\x1b[3G\x1b[0K")[0]).toBe("AB");
  expect(paint("\rABCDE\x1b[3G\x1b[1K")[0]).toBe("DE");
  expect(paint("\x1b[2K")[0]).toBe("");
  const rows = "\x1b[Hone\x1b[2;1Htwo\x1b[3;1Hthree\x1b[2;2H";
  expect(paint(rows + "\x1b[J").slice(0, 3)).toEqual(["one", "t", ""]);
  expect(paint(rows + "\x1b[1J").slice(0, 3)).toEqual(["", "o", "three"]);
  expect(paint("\x1b[2Jmain").filter(Boolean)).toEqual(["main"]);
  expect(paint("\x1b[?1049halt").filter(Boolean)).toEqual(["alt"]);
  expect(paint("\x1b[?1049l!\x1b[3J")[1]).toBe("main!");
  expect(paint("\x1b[?1049h").every(line => !line)).toBe(true);
});

test("screen ignores OSC, style and visibility changes, answering the real Kitty probe once", () => {
  const { write, frames, replies } = observer();
  write("\x1b[?2026h\x1b]0;hidden\x1b[?2026l\x1b[?u\x07\x1b[?25l\x1b[31mvisible");
  write("\x1b]8;;hidden\x1b");
  write("\\\x1b[0m\x1b[?25h\x1b[?");
  expect(frames).toHaveLength(0);
  expect(replies).toHaveLength(0);
  write("u\x1b[?u!\x1b[?2026l");
  expect(replies).toEqual(["\x1b[?7u\x1b[?62;c"]);
  expect(frames[0].trim()).toBe("visible!");
});

test("screen waits for plain output to settle and never publishes an unfinished or pre-input paint", async () => {
  const { write, frames, screen } = observer();
  write("old");
  write("\rnew\x1b[");
  await Bun.sleep(10);
  expect(frames).toHaveLength(0);
  write("K");
  await Bun.sleep(10);
  expect(frames.map(frame => frame.trim())).toEqual(["new"]);
  write("\x1b[?2026h\x1b[Hbad");
  await Bun.sleep(10);
  expect(frames).toHaveLength(1);
  screen.input();
  write("\x1b[?2026l\x1b[?2026h\x1b[Hyes\x1b[?2026l");
  expect(frames.map(frame => frame.trim())).toEqual(["new", "yes"]);
  write("\x1b[?20");
  screen.input();
  write("26h\x1b[Hold\x1b[?2026l\x1b[?2");
  screen.input();
  write("5h\x1b[?2026h\x1b[Hnow\x1b[?2026l");
  expect(frames.map(frame => frame.trim())).toEqual(["new", "yes", "now"]);
});

for (const scenario of ["tui", "switch"] as const) {
  test("cursor-addressed " + scenario + " rows on a real PTY", async () => {
    for (const mode of ["synchronized", "plain"]) {
      const row = await runTrial(config(), "codedive", client(0, mode), scenario, Bun.nanoseconds(), 3000);
      expect(row).toMatchObject({ status: "pass", issues: [] });
    }
  }, 10_000);
}

test("observer applies ECH, insert/delete characters and insert/delete lines", () => {
  const { paint } = observer();
  expect(paint("> src/\x1b[3G\x1b[4X")[0]).toBe(">");
  expect(paint("\rABC\x1b[2G\x1b[2@")[0]).toBe("A  BC");
  expect(paint("\x1b[2P")[0]).toBe("ABC");
  expect(paint("\x1b[2;1Htwo\x1b[2L").slice(0, 4)).toEqual(["ABC", "", "", "two"]);
  expect(paint("\x1b[2M")[1]).toBe("two");
});

test("marker writes use physical columns and follow edits, scrolling and alternate screens", () => {
  const paints: string[][] = [];
  const screen = new TerminalScreen((_, touched) => paints.push(touched));
  const paint = (body: string) => {
    screen.write(Buffer.from("\x1b[?2026h" + body + "\x1b[?2026l"));
    return paints.shift();
  };
  const pair = ["[session:a]", "[tail:a]"];
  expect(paint("\x1b[4;1H  界[session:a] [tail:a]")).toEqual(pair);
  expect(paint("\x1b[4;16H ")).toEqual([]);
  expect(paint("\x1b[4;17H[")).toEqual(["[tail:a]"]);
  for (const op of ["@", "P", "L", "M"]) expect(paint("\x1b[4;1H\x1b[" + op)).toEqual(pair);
  expect(paint("\x1b[36;1H\n")).toEqual(pair);
  expect(paint("\x1b[?1049h")).toEqual([]);
  expect(paint("\x1b[?1049l")).toEqual(pair);
  expect(paint("\x1b[5;1H[tail:other\x1b[2K")).toEqual(["[tail:other"]);
  expect(paint("\x1b[5;1H[tail:b]\r\x1b[@\x1b[L\x1b[M")).toEqual(["[tail:b]"]);
  screen.write(Buffer.from("\x1b[3;5H\x1b[11X\x1b["));
  expect(() => screen.flush(true)).toThrow("unexpected extra tail");
});

test("dirty tail survives masks at inherited prefix, key, closing and wide cells", () => {
  for (const [col, mask] of [[18, "X"], [19, "X"], [23, "X"], [31, "X"], [29, "X"],
                             [18, " "], [19, "\x1b[X"], [17, "界"], [18, "界"],
                             [19, "\x1b[@"], [28, "\x1b[2@"], [19, "\x1b[P"]] as const) {
    const paints: string[][] = [];
    const screen = new TerminalScreen((_, markers) => paints.push(markers));
    const pair = "[session:c01-024][tail:c01-024]";
    screen.write(Buffer.from("\x1b[?2026h" + pair + "\x1b[?2026l"));
    screen.write(Buffer.from("\x1b[?2026h\x1b[1;28H999\x1b[1;" + col + "H" + mask +
      "\x1b[2J\x1b[H" + pair + "\x1b[36;1Hclock\x1b[?2026l"));
    expect(paints[1]).toContain("[tail:c01-999]");
  }
});

test("one contiguous multi-digit key update emits no intermediate sessions", () => {
  const paints: string[][] = [];
  const screen = new TerminalScreen((_, markers) => paints.push(markers));
  screen.write(Buffer.from("\x1b[?2026h[session:c01-009][tail:c01-009]\x1b[?2026l"));
  screen.write(Buffer.from("\x1b[?2026h\x1b[1;14H010\x1b[1;28H010\x1b[?2026l"));
  expect(paints[1]).toEqual(["[session:c01-010]", "[tail:c01-010]"]);
  screen.write(Buffer.from("\x1b[?2026h\x1b[1;28H99\x1b[1;30H界\x1b[2K\x1b[?2026l"));
  expect(paints[2]).toContain("[tail:c01-990]");
});

test("wall-clock checks reject future, expired and reversed ages even with a fresh monotonic origin", async () => {
  const clock = Date.now;
  const snapshot = freezeCatalog(bundle)!;
  try {
    for (const [start, end] of [[-1, 0], [3600000, 3600001], [0, -1], [1, 3600000], [5, 4]]) {
      let reads = 0;
      Date.now = () => snapshot.fetchedAt + (reads++ === 0 ? start : end);
      const row = await runTrial(config(), "prime", client(0), "tui", Bun.nanoseconds(), 3000, snapshot);
      expect(row).toMatchObject({ status: "fail", catalog_age_ms_at_start: start, catalog_age_ms_at_end: end });
    }
  } finally { Date.now = clock; }
}, 10_000);

for (const [scenario, fault, reason] of [
  ["tui", "stale", "early PTY exit"], ["tui", "erased", "early PTY exit"],
  ["tui", "bare", "early PTY exit"], ["tui", "unrelated-highlight", "early PTY exit"], ["tui", "deselect", "early PTY exit"],
  ["throughput", "exit24", "early PTY exit"], ["throughput", "exit25", "early PTY exit"],
  ["throughput", "exit0", "early PTY exit"],
  ["throughput", "appended", "unexpected extra tail"], ["throughput", "unfinished", "unexpected extra tail"],
  ["throughput", "open-key", "unexpected extra tail"], ["throughput", "open-erase", "unexpected extra tail"],
  ["throughput", "cursor-dup", "unexpected extra tail"], ["throughput", "clock-dup", "unexpected extra tail"],
  ["throughput", "hidden", "unexpected extra tail"],
  ["throughput", "mask-key", "unexpected extra tail"], ["throughput", "cross-input", "unexpected extra tail"],
  ["throughput", "mask-printable", "unexpected extra tail"],
  ["throughput", "mask-ich", "unexpected extra tail"],
  ["throughput", "final", "unexpected extra tail"], ["throughput", "double", "unexpected extra tail"],
  ["throughput", "split", "unexpected extra tail"], ["throughput", "overprint", "unexpected extra tail"],
  ["throughput", "late", "unexpected extra tail"],
  ["throughput", "slow-duplicate", "unexpected extra tail"],
  ["throughput", "prefilled", "unexpected extra tail"], ["throughput", "intruder", "unexpected extra tail"],
  ["cold", "mismatch", "unexpected extra tail"], ["tui", "multiple", "unexpected extra tail"],
  ["cold", "dead", "missing live daemon attachment"], ["cold", "disconnected", "missing live daemon attachment"],
  ["cold", "unrelated", "missing live daemon attachment"],
  ["cold", "server-shutdown", "missing live daemon attachment"],
  ...["shutdown-rd", "shutdown-wr", "shutdown-rdwr"].flatMap(fault => [
    ...scenarios.map(scenario => [scenario, fault, "missing live daemon attachment"] as const),
    ["throughput", fault + "-first", "missing live daemon attachment"] as const,
  ]),
  ["tui", "offline", "missing live daemon attachment"], ["switch", "offline", "missing live daemon attachment"],
  ["throughput", "offline", "missing live daemon attachment"], ["throughput", "one-offline", "missing live daemon attachment"],
  ["throughput", "shared", "missing live daemon attachment"],
  ["throughput", "shared-extra", "missing live daemon attachment"],
  ["switch", "dual-replace", "missing live daemon attachment"], ["throughput", "dual-replace", "missing live daemon attachment"],
  ["switch", "alternate", "missing live daemon attachment"], ["throughput", "alternate", "missing live daemon attachment"],
  ["tui", "late-attach", "missing live daemon attachment"], ["switch", "late-attach", "missing live daemon attachment"],
  ["tui", "reconnect-replace", "missing live daemon attachment"], ["switch", "reconnect-replace", "missing live daemon attachment"],
  ["throughput", "late-attach", "missing live daemon attachment"], ["throughput", "reconnect-replace", "missing live daemon attachment"],
  ["throughput", "replace-at-1", "missing live daemon attachment"],
  ["throughput", "replace-at-25", "missing live daemon attachment"],
  ["throughput", "drop-after-25", "missing live daemon attachment"], ["throughput", "replace-after-25", "missing live daemon attachment"],
  ["throughput", "offline-25", "missing live daemon attachment"],
  ["reconnect", "disconnected", "missing live daemon attachment"], ["reconnect", "cached", "missing live daemon attachment"],
  ["reconnect", "exit12", "early PTY exit"],
  ["reconnect", "duplicate-paint", "lost job or duplicate event"], ["reconnect", "transient", "lost job or duplicate event"],
  ["reconnect", "before-detach", "lost job or duplicate event"],
  ["reconnect", "added-event", "reconnect discontinuity"],
  ["reconnect", "drift-paint", "reconnect discontinuity"],
  ["reconnect", "appended", "unexpected extra tail"], ["reconnect", "foreign", "unexpected extra tail"],
  ["reconnect", "repeat", "unexpected extra tail"], ["reconnect", "vanished", "wrong session or tail"],
  ["reconnect", "static", "no live job under daemon"], ["reconnect", "replace", "reconnect discontinuity"],
] as const) {
  test("rejects " + scenario + " / " + fault, async () => {
    const row = await runTrial(config(), "prime", client(0, fault), scenario, Bun.nanoseconds(), 5000);
    expect(row).toMatchObject({ status: "fail", surviving_processes: 0 });
    if (fault === "exit12") expect([[reason], ["missing live daemon attachment"]]).toContainEqual(row.issues);
    else expect(row.issues).toEqual([reason]);
    if (scenario === "throughput") expect(row).toHaveProperty("wrong_session_checks_passed", false);
    if (scenario === "throughput" && fault.startsWith("shutdown-")) {
      if (fault.endsWith("-first")) expect(row).toHaveProperty("verified_completions_per_client.2", 1);
      else expect(row).toHaveProperty("verified_completions_per_client", [0, 0, 0, 0]);
    }
    if (scenario === "throughput" && ["shared", "shared-extra", "late-attach", "one-offline"].includes(fault))
      expect(row).toHaveProperty("verified_completions_per_client", [0, 0, 0, 0]);
    if (scenario === "throughput" && ["offline-25", "replace-at-25", "dual-replace", "alternate"].includes(fault))
      expect(row).toHaveProperty("verified_completions_per_client.2", 25);
    if (scenario === "throughput" && fault === "reconnect-replace")
      expect(row).toHaveProperty("verified_completions_per_client.2", 0);
    if (fault === "replace-at-1") expect(row).toHaveProperty("verified_completions_per_client.2", 1);
    if (scenario === "tui" && fault === "offline") expect(row).toHaveProperty("failure_context.last_owned_peers", 0);
    if (scenario === "reconnect") expect(row).toHaveProperty("session_integrity_passed", false);
  }, 10_000);
}

for (const mode of ["previous", "previous-near", "distant", "echo", "echo-cursor", "echo-middle",
                    "echo-decorated", "echo-hidden", "bare-prompt", "trailing-at", "echo-down", "echo-up",
                    "echo-up-cursor", "echo-before-insert", "echo-scroll", "echo-underscore",
                    "bare-at", "bare-cursor", "unlisted", "old-file"]) {
  test("a bare src/ and an unrelated selection time out / " + mode, async () => {
    const row = await runTrial(config(), "prime", client(0, mode), "tui", Bun.nanoseconds(), 500);
    expect(row).toMatchObject({ status: "timeout", issues: ["timeout"], catalog_cache_hit: true });
  });
}

for (const mode of ["menu", "highlight", "menu-after-prompt", "menu-displaced", "menu-displaced-bare",
                    "menu-ascii", "menu-src", "menu-file-at"]) {
  test("a new menu or highlighting the existing bare candidate makes it actionable / " + mode, async () => {
    const row = await runTrial(config(), "prime", client(0, mode), "tui", Bun.nanoseconds(), 3000);
    expect(row).toMatchObject({ status: "pass", issues: [] });
  });
}

test("Prime header repaint can rewrite the selected pair before the next input", async () => {
  const row = await runTrial(config(), "prime", client(0, "header"), "throughput", Bun.nanoseconds(), 5000);
  expect(row).toMatchObject({ status: "pass", verified_completions_per_client: [25, 25, 25, 25] });
}, 10_000);

test("a split synchronized header finishes before the next key and at the final tail", async () => {
  const row = await runTrial(config(), "prime", client(0, "slow-header"), "throughput", Bun.nanoseconds(), 5000);
  expect(row).toMatchObject({ status: "pass", issues: [], surviving_processes: 0,
    verified_completions_per_client: [25, 25, 25, 25], wrong_session_checks_passed: true });
}, 10_000);

for (const scenario of ["tui", "switch", "throughput"] as const) {
  test("Prime-style dual connections in either descriptor order / " + scenario, async () => {
    for (const mode of ["dual", "dual-reverse"]) {
      const row = await runTrial(config(), "prime", client(0, mode), scenario, Bun.nanoseconds(), 5000);
      expect(row).toMatchObject({ scenario, status: "pass", issues: [] });
      if (scenario === "throughput") expect(row).toHaveProperty("verified_completions_per_client", [25, 25, 25, 25]);
    }
  }, 12_000);
}

for (const scenario of ["switch", "throughput"] as const) {
  test("Prime first Left replaces the initial chat with a persistent roster / " + scenario, async () => {
    const row = await runTrial(config(), "prime", client(0, "first-left"), scenario, Bun.nanoseconds(), 5000);
    expect(row).toMatchObject({ status: "pass", issues: [] });
    if (scenario === "throughput") expect(row).toMatchObject({
      verified_completions_per_client: [25, 25, 25, 25], wrong_session_checks_passed: true,
    });
  }, 10_000);
}

test("Prime-style sticky search and footer redraws preserve just the current tail", async () => {
  const adapter = { ...client(0, "sticky"), clear: "\x15", roster: "navigate" };
  for (const scenario of ["throughput", "switch"] as const) {
    const row = await runTrial(config(), "prime", adapter, scenario, Bun.nanoseconds(), 5000);
    expect(row).toMatchObject({ status: "pass", issues: [] });
  }
}, 12_000);

test("Codedive initial views, roster repaints and selected session pairs", async () => {
  for (const scenario of ["cold", "tui", "switch", "throughput"] as const) {
    const row = await runTrial(config(), "codedive", client(0, "initial"), scenario, Bun.nanoseconds(), 5000);
    expect(row).toMatchObject({ scenario, status: "pass", issues: [] });
    if (scenario === "throughput") expect(row).toHaveProperty("verified_completions_per_client", [25, 25, 25, 25]);
  }
}, 25_000);

test("a new job survives transcript scroll, footer redraws and both reconnect boundaries", async () => {
  const adapter = { ...client(0, "command"), path: host.PATH, jobCommand: "!sleep 777", jobProcess: "sleep" };
  const row = await runTrial(config(), "prime", adapter, "reconnect", Bun.nanoseconds(), 3000);
  expect(row).toMatchObject({ status: "pass", session_integrity_passed: true, surviving_processes: 0 });
  expect(row).toHaveProperty("job_pid");
  expect(row).toHaveProperty("job_start");
});

test("successful teardown discovers an unsampled detached worker before the next trial", async () => {
  const sentinel = join(root, "orphan-survivor");
  const adapter = client(0, "orphan");
  adapter.command.push(sentinel);
  const row = await runTrial(config(), "prime", adapter, "tui", Bun.nanoseconds(), 5000);
  expect((await runTrial(config(), "prime", client(0), "tui", Bun.nanoseconds(), 3000)).status).toBe("pass");
  watchForSurvivor(sentinel);
  expect(row).toMatchObject({ status: "pass", surviving_processes: 0 });
  expect(Number(Reflect.get(row, "tracked_descendants"))).toBeGreaterThanOrEqual(1);
}, 12_000);

for (const mode of ["reaped", "detached"]) {
  test("counts a 500 ms CPU worker once when " + mode, async () => {
    const row = await runTrial(config(), "prime", client(0, mode), "tui", Bun.nanoseconds(), 20_000);
    expect(row).toMatchObject({ status: "pass", tracked_descendants: 1, surviving_processes: 0 });
    const cpu = Number(Reflect.get(row, "cpu_ns"));
    expect(cpu).toBeGreaterThan(400_000_000);
    expect(cpu).toBeLessThan(750_000_000);
  }, 25_000);
}

test("cleanup retains a detached daemon after an immediate or delayed cold launcher crash", async () => {
  const sentinel = join(root, "survivor");
  for (const fault of ["instant", "crash"]) {
    const adapter = client(0, fault);
    adapter.command.push(sentinel);
    const row = await runTrial(config(), "prime", adapter, "cold", Bun.nanoseconds(), 3000);
    expect(row).toMatchObject({ status: "fail", issues: ["early PTY exit"], tracked_descendants: 1, surviving_processes: 0 });
  }
  expect((await runTrial(config(), "prime", client(0), "tui", Bun.nanoseconds(), 3000)).status).toBe("pass");
  watchForSurvivor(sentinel);
}, 10_000);

test("CLI retains the successful prefix and a failed allocation when the temporary parent vanishes", async () => {
  const parent = join(root, "temporary");
  mkdirSync(parent);
  const candidate = config();
  candidate.codedive = client(0, "allocation");
  candidate.codedive.command.push(parent, parent + "-moved");
  const file = join(root, "allocation.json");
  writeFileSync(file, JSON.stringify(candidate));
  const child = Bun.spawn([process.execPath, runner, "--config", file, "--out", output + ".partial",
    "--score", report + ".partial"], { env: { ...host, TMPDIR: parent }, stderr: "pipe" });
  expect(await child.exited).toBe(1);
  const raw = await Bun.file(output + ".partial").json();
  const rows = raw.blocks[0].arms[0].trials;
  expect(rows[0].status).toBe("pass");
  expect(rows[2]).toMatchObject({ status: "fail", issues: ["temporary directory allocation failed"] });
  expect(rows[3].status).toBe("not_run");
  expect(await Bun.file(report + ".partial").json()).toMatchObject({ status: "invalid", raw_input: raw });
}, 15_000);

const failures = [
  ["cold", "refresh", { catalog_refresh_or_fallback: true }],
  ["cold", "drift", { catalog_refresh_or_fallback: true }],
  ["cold", "missing", { snapshot_end_sha256: null }],
  ["cold", "fallback", { catalog_refresh_or_fallback: true }],
  ["cold", "unproved", { catalog_cache_hit: false }],
  ["tui", "timeout", { status: "timeout" }],
  ["tui", "echo-down", { status: "timeout" }],
  ["switch", "switch", { issues: ["wrong switch tail"] }],
  ["reconnect", "lost", { session_integrity_passed: false, issues: ["reconnect discontinuity"] }],
  ["reconnect", "duplicate", { session_integrity_passed: false, issues: ["lost job or duplicate event"] }],
  ["reconnect", "extra", { session_integrity_passed: false, issues: ["wrong session or tail"] }],
  ["throughput", "wrong", { wrong_session_checks_passed: false, issues: ["wrong session or tail"] }],
] as const;

// Reuse a complete series for the single-trial fault checks below.
let control: Awaited<ReturnType<typeof runBenchmark>> | undefined;
const mockDelayUs = 4000;
const equalTime = { numerator: mockDelayUs, denominator: mockDelayUs };
const frozenProtocol = {
  measurements_admitted: true,
  acceptance: {
    target_status: "frozen",
    target_ratio: { numerator: 5, denominator: 4 },
    scenario_floors: Object.fromEntries(scenarios.map(id => [id, equalTime])),
  },
};
for (const fast of [true, false]) {
  test("33 paired blocks, " + (fast ? "faster" : "slower") + " mock Codedive", async () => {
    let observations;
    if (fast) {
      writeFileSync(configPath, JSON.stringify(config(client(160_000))));
      const child = Bun.spawn([process.execPath, runner, "--config", configPath, "--out", output, "--score", report],
        { stderr: "inherit" });
      expect(await child.exited).toBe(0);
      observations = await Bun.file(output).json();
    } else {
      observations = await runBenchmark(config(client(0), client(mockDelayUs)));
    }
    const result = scoreObservations(observations);
    if (result.status !== "scored") throw new Error(result.reason);
    console.log("Mock paired ratio", result.point_estimate.toFixed(2), result.scenarios.map(s => s.paired_ratio_p50.toFixed(2)));
    expect(result.meets_frozen_target).toBeNull();
    expect(result.meets_point_target).toBe(result.meets_reference_v1);
    expect(scoreObservations(observations, frozenProtocol)).toMatchObject({
      status: "scored", target_status: "frozen", meets_frozen_target: null,
    });
    const manifest = { ...observations.manifest, protocol_parity_passed: true };
    expect(scoreObservations({ ...observations, manifest }, frozenProtocol)).toMatchObject({
      protocol_parity_passed: true, renderer_rss_spread_bytes: null, meets_frozen_target: null,
    });
    expect(result.point_estimate > 1).toBe(fast);
    expect(result.measured_blocks).toBe(30);
    expect(result.warmup_blocks).toBe(3);
    expect(observations.manifest.deadline_ns).toBe(120_000_000_000);
    if (fast) {
      expect(await Bun.file(report).json()).toEqual(result);
      control = observations;
    }
    const raw = fast ? output : output + ".slow";
    if (!fast) writeFileSync(raw, JSON.stringify(observations));
    const cli = Bun.spawnSync([process.execPath, scorer, raw]);
    expect(cli.exitCode).toBe(0);
    expect(JSON.parse(cli.stdout.toString())).toEqual(result);

    let end = 0;
    let fetchedAt = 0;
    for (const { block, arms } of observations.blocks) {
      const first = arms[0].trials[0];
      expect(first.catalog_fetched_at_ms).toBeGreaterThanOrEqual(fetchedAt);
      fetchedAt = first.catalog_fetched_at_ms;
      expect(arms.map((a: { arm: string }) => a.arm)).toEqual(
        block % 2 === 0 ? ["prime", "codedive"] : ["codedive", "prime"]);
      for (const { trials } of arms) {
        let age = 0;
        expect(trials.map((t: { scenario: string }) => t.scenario)).toEqual([...scenarios]);
        expect(trials[0].first_paint_ns).toBeGreaterThan(0);
        expect(trials[0].first_paint_ns).toBeLessThanOrEqual(trials[0].elapsed_ns);
        expect(trials[0].live_descendants).toBeGreaterThan(0);
        expect(trials[3].session_integrity_passed).toBe(true);
        expect(trials[4].verified_completions_per_client).toEqual([25, 25, 25, 25]);
        for (const row of trials) {
          expect(row.started_ns).toBeGreaterThan(end);
          end = row.started_ns + row.elapsed_ns;
          expect(row.catalog_fetched_at_ms).toBe(first.catalog_fetched_at_ms);
          expect(row.snapshot_sha256).toBe(first.snapshot_sha256);
          expect(row.catalog_age_ms_at_start).toBeGreaterThanOrEqual(age);
          age = row.catalog_age_ms_at_end;
          expect(age).toBeGreaterThanOrEqual(row.catalog_age_ms_at_start);
          expect(row.surviving_processes).toBe(0);
          expect(row.snapshot_end_sha256).toBe(row.snapshot_sha256);
          expect(row.tree_samples).toBeGreaterThan(0);
        }
      }
    }
  }, 900_000);
}

for (const [scenario, fault, expected] of failures) {
  test("withholds score for " + scenario + " / " + fault, async () => {
    // Filtered runs need one control of their own, with no artificial delay.
    if (!control) {
      control = await runBenchmark(config());
      expect(scoreObservations(control).status).toBe("scored");
    }
    const bad = structuredClone(control);
    const timeout = "status" in expected && expected.status === "timeout";
    const row = await runTrial(config(), "prime", client(0, fault), scenario,
      Bun.nanoseconds(), timeout ? 500 : 10_000);
    expect(row).toMatchObject({ status: "fail", ...expected });
    if (fault === "wrong") expect(row).toHaveProperty("verified_completions_per_client.1", 2);
    if (timeout) expect(row).toMatchObject({ issues: ["timeout"], catalog_cache_hit: true });
    bad.blocks[0].arms[1].trials[scenarios.indexOf(scenario)] = row;
    const result = scoreObservations(bad);
    expect(result).toMatchObject({ status: "invalid", reason: "block 1.prime." + scenario + " requires status pass" });
    expect(result).not.toHaveProperty("meets_point_target");
  }, 900_000);
}

test("missing bundle preserves every unattempted row and an invalid CLI report", async () => {
  const missing = join(root, "missing.json");
  writeFileSync(missing, JSON.stringify({ ...config(), bundle: join(root, "absent") }));
  const child = Bun.spawn([process.execPath, runner, "--config", missing, "--out", output + ".bad",
    "--score", report + ".bad"], { stderr: "pipe" });
  expect(await child.exited).toBe(1);
  const invalid = await Bun.file(report + ".bad").json();
  expect(invalid.status).toBe("invalid");
  expect(invalid.raw_input.blocks).toHaveLength(33);
  expect(invalid.raw_input.blocks[0].arms[1].trials[0]).toMatchObject({
    status: "fail", catalog_sha256: null, bundled_catalog_present: false,
  });
}, 30_000);

test("catalog freshness excludes negative, fractional and expired ages", () => {
  expect([-1, 0, 1.5, 3_599_999, 3_600_000].map(fresh)).toEqual([false, true, false, true, false]);
});

test("CLI rejects colliding paths before running any command", () => {
  const result = Bun.spawnSync([process.execPath, runner, "--config", mock, "--out", mock]);
  expect(result.exitCode).toBe(2);
});

// Public Prime Agent v0.10.10 models.bundled.json, Brotli + Base64. See README for license.
function catalogFixture() {
  return "W6b3amZQtwPanfeaXaJ6KeMH3SGivNS8FfBaQOUwpRsGf49DcmDmkmLqliSP5b5Gjc+bOpeI4sck6wDbGEr1UVRlaCzlyvuGYSLHiaYe0XfoW/tS+RWqq15P/xkZFkLgEpeK8Fl8zJwWf4QMI62UAp3S7fOcnMwBWhr6o3m5DnC7xwD5Yk7/dO19H6wnKXWPGWDace4qBAqOA/OIYDpJ2cZ/LpRB6eyMeCtT9fXd8S9lgbGgNPzcCuOU+tKc6CN1aqchgKQHSCiYskoRtcI98Td+AgNwdeIHSBdUp3riYh2GvcXbUq2yShL61JX7Pmyvg2DQcUlng0rZNS9WDCmFAthJTp1xk7w6M1WdVly29kTapNmrx5RV7RSewKcMwg4T+H/+arO1kAQE/9x321daLYFmKMBC7v/3VbMWlGYcQi7dtCYA6hxxglOQvSmeXvoX72EI0vJZUTNOIRG47743w/+JGQEguR6B8ljBUbNBow2pCqnasran2t3KWzb/3ncLfOD7HFBSQYXNSdttUVRr3y+rpDN7xiF5xqeqd2QNohdd/bfOOI9kHF/zXNx09bkxZw0S1AkphETFkSD5L//biK6uUsTsyPXIOHpCgmrBijGGsFASXkWu4GsnD1hFNhG9+IY2iKbwLWMWggb8d3adXSRAGPNbeGS/LNuh5+V++SagoqUhm6mFTDOwKRfKkWaS/KO5lRCqKy32Zcy+YAZ/sW1ny90LCAgImajWy37/Bi6iBwHfa6v9uZMQEDDiZDcq5mzEel1fsQIDd2D5HvtDwVszsWvmJ0RTpkmGv7Zi6RWrSzu9tdpxgNsfQI8MRSo/9vWzRx2RMjfqxGtHbHoGt+iMdGnqD+4vfatoflvsi/6tYjMWZEs09flj3kY17VHt3zgkd2l4zsHWuCWdBIKz/BYpuSQht6dxPOpsZaK2FQ1MRquiGGLtX43v0+wDyWTd/1rRz6IsKsCRJu+pFH5YeUvh7ywNtVYZMeH0lbKEY39PSGYSL2Hh0qGvBIeQXtMKGfWRr3W9vjo4avU0zEOmrrZy37/BYNJWTR/9ayCG0N/8BGsk+uzb+IybqrRD/1FNN25CrR1zYJpy15JpcAByovY6vQ+F1V2X6QFDZyREgS/kpiCPqsiKjp0+KVULjq1Nby8gcrJGWYCk+duhVQ8qwWHEqf/oXleTHzaH6ZDroqgG072gcpF/4QEyVkQkZIHHKYaPY36n/YETjlxQVU829FsNzxH4Oeex0n8/luRQ1uBK24U42P5FF462OlAqUaRsv3CALkiPZZT310c2yHuDpPfUKAecgzGk1poL+FtOhGV4byeFSqUq5aCuO2VRbuAUCivqjLS5UC3haPqUrW/ZIIxZ3Xc25PNZnbdGUXIi9hUDLVz4A9UkBLFqQ4aLKa3uyvV+bmQSe8ZxrzhFRtLeezkGcdZ5zRfQOCT8JlVsIZ3OTj7TVIhrjEUIgxU8OM3ODrhAEej3ZJ+T1qRbQY+okcR1ZUBftfuy/kRG1coUuSzm6byoU1D/ztte3coowJ28WH3SaNxrqH3Fchftz4ik49mGBuGoeZXfxw1Bx2LmDG+6FBDLAXlxcCIyq1QmtubZihvF9nouCpW4CKs68TWeru0AF9OQKW3zX5Q4fzxhb14LZz5k4HEmOqRybkambykxKH/coPxJnhuVKV3jHewB/2ekIJFDTtJTmJSOzcgUIa1UzpsIUYj02/3QKj9UUkJz3hSLWRMm0hrW8I+Ibpz8MdjeUbrGjOc2u0JdAkVrb3ymb7ViiYSJ44bb/6NYPJEwEd7JPi8SBaLSI1Y7ocRJ+IXOyXzJik+Oue4jqqqbi+Lfp5/sGpRc95tcppRs24st3q89suolnZj8key9xCDgMoNJhWKeBL0L7yjeaJqpDP50DKxng3hQE9UClU82b/xl8ZeCpgA7J7uSO7eHauIvSpwMSKm/G9S61KRv2gux0pMNyZk8MOkssUPxksWgJq0/73epLLhOOanV978DcIIrgyrqYIUuMmNvYRXkxJKHZRmogH7jP+tTNgpjKiiHJ9/KdtCgYoHAnNtDw+oAc84aPDFJB541/KLA+ERJXV8vSMBuKzRNZmtKmtCvlD30SO0/QCG/J8A4RbHjhjpNQw9CG+RsAUl39gehac2BpSEkZJpkbFFFX5TwQLuVhQMs6EH4T7pPabkbxM7QHBhahERxRhlbUJAZ/sO/bfDhrsmX0iazdJTgIz/jX3L3qIoKxUll7C2uApw796UVP+Xg1s/WUlqBTWJnyEqtYzSGSn0JqnCcKaE5kPJMLVHF/xB7dXDAE6EJtrhigVSu3kBkK99Vp1WWlYfktLMYDgJQ2YKu3V+2RPWD5MwAQB9CROR66BFTrduRYAm28We2f4gcdZkPXdfvJnOl5LR4pSJ6TAqtvUZ++mR8f9m1isDSKnfeAJhsWENQoD7RyWyY0QyuVFln4MUFq7r5py4zR5ZOciHranUgeiSS5Q9/f+tMbVQKe00m3jRHixYkCOY1P3H4xY3x0i4dOKdWzg8nrVoa8RXHSIiBAOo6BKQ6tXhZCgqB8/Nm1S3pI5v8IEOVdyLLSJb+Qha4eSlPU8PmncDc/MaSnaL1yM40fKegdHVA0oK8yFAmITf7rHZpIGt9pS+Azwiy9cLTGR47KgSHis5ES9h2ah3afbKqP1cNIg8K5qmPX43pf/wTXLTsBKyYx/ZKT/DeA2R6mGC982L5TFUBOX5U/h4K9kSoGsqrPgsGW2wjgYq0VAGDrAWxyShjaZ6pqZ1t5+WEHVswJbUXx95261MjhNAh1vjrRBvg0/8jJAblL1Mmf0MDQHH+iy8q1SlFZbb0u3b/PQEnsqrWKt9T0tN5USw2TZTKuc0aXjJ34yLvutFq541ELbtuhNrVihUS5oIh+8I0D37+m5LO7bGNp0d9JRgQ0lU8QKqI0SdH+szT2D6NKGIcW13xMAHVUI3FpugO26ryRuIj3vWEmx4UxJZJg7TXywp/0nkXKG1zHtamv1HGH6MdOCZ/bsbJr/HVsiIi7J4HMwVp4VdB+OHmHn77zniqOFswxZnzxLLsTkGKIA+ZBU4uC8MW0nEyGLCdbxu254K3fjQeR7NGlwUWp3FuIOGzW53EwkVvv3OmhFLE6w2GeePh4FWAezFkw1ddmQM37DQOPfN2Rg2MUb+hYBw0Lc5q7Whr7GswUxLjl/rr4Z8HSLHrNsIOMA0PAGUPJu/CSsXDIQ6dQduvJKoLGC0p14aGcbkBvq6V4SboyeiDKtjjGNou9pou6/eTUi3SuBaX9sssK38Oo6fJmo0QZzQMB3Iiwjfui7HlOX6Ws+MtuaUy+mHJedNg7OrMMW3iizc2RWHC2zM6zh50s6T3+Brw+94xv+RS9Fpy8lUehQ8C4ytMdvg9XtC1KfqO48lw8ZnrMtd5DteVAhglrXTbZOqnNPqWqnkG8EoqD2KyTgVCT/hIo1kzwnpMg3CCVp3rDn3OFRY4wsg/1zBrRjjoeY4x+cfub7bYmLoWj8nJADoo3r1a1Z9nlTfnNyeIb98fsSL3u/g/gJwF2uvjwh/DIPCeD0S7Ojp8dAzeXVa2B8mEcOZQYtm5kAOaC2/VQuKqK4uz1UQyLWC/8nYUPi0VDKnxQFgfhVrE9PscwP/NcuGJtmsecLpCQU+Qaq9yNX0rWy3AokPCmsf5V0QxrDKjK30UauHqzaHQUnWXSxa9F+ifRxfHQK+7PiYpin+x6jTWWZ9JykmN0ihv9dUrE2F5Kgh2g2/NqXxWUq9NblUfwZfzMZbfCH/Sq6YPL9WgRvq8dnHU/0OujV6pGKnc1k0T/nDSGqVDF1bM4UGvdV6VPLywPYbK4UGvaV6lmHJf9f4NM5TKH2nR65dXKM7c01B6r+dW+J1epbyue3xH7UZJZW37mM5IiZygyihHidkJcfxC9cQHp56/FyH9GAWBrY4D6ej0RAzMMzMpSxjQEPqJiD05PRTmxxsN/hfCSD8OF/toX5xBVGUoy2+BHMgQHRsERYaIgXlmJlWK+033VvjwOyRF6tFqlGxCSwy2XLsz8rDLfEVVRXFTyqkPQ22b2xyvONaG5HiomrCQBzmvBc/AqlNQkpzckN9EJ9ujCXIO6YXVCv52vcxR3Rd/hIW3QeZallVro1qWqyYgqdl3x+ICiHd/WlFLcspRUFxdI61oJVawg0FeKzeiS0DLYXrHD7dGiWDOm1A7e4xQBZ9tBcByh3Rwerg1Wj4LFm8GkuPKfz0e2GS6bMM05jZlG/2H3oDDavHQwhyWc4pN2kbXodWOyqB4CverDpRPFKJM7Ajc4R+WJBd/7dPeKNvwhjwt4XgEapoWiC38XI/wIbxYnPARwGL4h4/UuIkfAXoL8ngiskjym+JyAkiAyvw/4t4K03i1K53V7sv+E663RkVWy9M2+g2+DZ2KIpClWXSzhpcsfc4IbBH9RtmGQgXc5GkM/UbYhkaxPTK0g04nMsKmU3yPKGMUg8PTsNql42zkH1s7oCZnTYGzQmEMtgcOGA35CI9L+dsFNz8jo+90cNju9yT4ag2qNd4YVm6CJ8Gdy96CKSDgy8UZpNT+NYmowJsSyoM16WLCyj5B1qBCCBGsM1n1JFUtjgR9IVO0Ro5a2+lp7jgR1ZCJJwIPLwwyummZJyVSwi2diGxPMp+ToKxmTox1Y3/57dqjcXIomFjUqcR0wMeyXn8eJ1jBKyMo8B5pio5I4Y5WRRcy1iLMDDw2YwIPcgJAUWTYFx3x8E5wS1cs5dsRdVCnPgtjaRTB/M0r5HcdKFUo5BhgaccyUrRSUY3ZYC3AE8KJphGSupVWo6BFM7DhY0IhpWHQpOTHRB1galuOw5pFVHdT4BGiShJt6VQKjUAqCksha80mCzJO/Jd4HOCrv9JecUYb5nei7andl7Qnsqoua1UT5JqsupDCIMYoVjuWiKlZRQ3RijoMVceCZiTMaAdC3MuKqUZ4TZKBvPoq4qUb3Jcgo2/1WTaL5npHbGhe1iGzHtUre6PTSX8MvJormvQ5iLk2x6kBfxkhjbzVZ94zoTd9Aobde7tmhBvqPdQpfelGuyz5UykMOHyGpEq4df0QzLsvYNbncsCcVxVGYI9/6ewT2eoq7YebNHT6z8G4W2Ist5njXXHNQob2gsDc9yWADh8LLvHE9Bp2O4Qu3MylNW3/ReL++oBsdM7RqL/TgDGP46E09TuIe2mcf1GAaD5dJcUNf5/3uIaXxJHy0/4Pm/zAYFEHFDixMmP6L/hvxu4iMEP2eCfV2Jh1+LIjzd/lkJUrTyV96bEOnt3B7vf+saqbVYJJNyiFJP+Z4OL+DkNbSSYX6VAW3g47OZuvVgmmI7a5WqULxRjhFEhd1C5hagl5VMZLaLoYdg0QA7ZvGtbwZUfb3zS72dn7/IhOT8XhxiNqKyovKUQ/F7gMNJScoZMG3OVuJ5DheQKRXO4hGKGY34muJ50UUo6QLqq0hirICFIEwzK4yUYouE1HLLYQSAwf4TAQGHRYBrfIQ11vt962Zxj8tcna7VYztzb/eL3otIBZxZnvlpIwXeJ4sIZGDnH8326cKWUZ9paEDrb8Vp3eOC2p/+F0lMV8eKqPoHp7hi8DIZltU3qWsZuGEEhauRlDNC9MHP9sey1jNx0hEXSmWlxkMQLcwm0zK/wJf1C0vXcC+l4AA3/FsXv6wpGE/KxGZz1/ggm4pQqPQWw4ImPGHlfPGA6+HGz3SC/z55/6m8WID2wI9hQH9U87UB+8wUVoROJ89GEYfOSCTPpPHU/BScgDMms/cXQECHfDP3QU6rT7tKEOnIREIPPm08Yt0AjkBQEWyMT3TAYh8BLvRTJzPXU8AUfhTB1Tz9NGB3Bc76WM79igo1UrCgBryssrnHiQnMZQ11D5zp206mDY43ww3vXTddJt9eKNXpVvUWkfOXyXwVNKIqH5QHRySIFC1QjVghv0qmLIxRMD5lRbXizatFTJ7mc+kYQc/HcVc4i2VBCLCnVsx7yI1YVCbsAz1ZpPxDVo/9bu/JCjGrOI9K1F2Z8+gSxsZRC+4ifQidLGbwFW12mSVgO3ffO/7QBqKiMH7vlO/XXFXu/MoerDTFBDd6MMYwIGLyGQ6ZMNHP2pS85fTo34SGgpmfV4wPyXQvNncSuuMKJG6K/8kYp56S4BTH82/NxE6f+mVL5/u+Lh8/nl/cmHi8X/oDBvX9z1/z+bmuBOBT/x9eR7W5Mg1rYqVRUKJkKIItClTgYTIfaeqJQ8ODmAjMQi0xphARXvhpaEVPHTF+FWfqAu8PdPAkmbgsXBl48faYFDwD8JguBZeIz+k+B8gWdXTWJtAgHWrTuCfkljYR4/KiUGThIgQ7HUtCLYMyLhWJsQBM3sH2wjTbhUBagPvE/g04L4dQ/Qp28nbjjANavFsqSELz054qeZBy1L/9T1S5HKE+tfClOANJnR/BWdrGTJS12ovdPdZlZ7nq/ogp1ku0YrwRBh0P7mydHnZI47zOXK89xcMvMjz7fnjpbfjQmDywpuRUpCbA+06h0h1kPPrbRs8DbfUQe6nPma1owcb/MTd/dMOaCaS24+3Ftw8EotD7wihBl+rip3F/ntvIIemoyNKUh6bYXI8BR2uIPLGhV3PTqsTFSBBznDfXm54raC23cLRL6sUIMdUg6uIL0BYfaKvIErYLaw0EMeUA6y8woGryzqH6AQCzo6IXx+CFEUzW/QWsnNiydOnqcYPMeDy34Jjd/vSO2YQH82ugn/j7qvF+cH11gUkMdIgFm1cS01zyWNvcER2XBQNfvjW9q3Q6xxQ2gb9UxSa7eWMeTE3dYYZ9X3OSf5YLT47exrblXWSUpi6zBrDn5YZcm4vJpXPvROSMs4KJu2if/jlQm/hgsWWVkJ4GaUe9hEY37L6wo4+TzQZwfQpdLg5fyeoSo1y+svxatiePbcrsdb0uDSmrIfXywU+xCvC13NzUAcsY9k3jcbNtCqfAvJxXH4fFtzo6myglGiWNrpd6RRPSrX6NkURT9aHam8SRafsCle3udQxkSTY8omx3OhqUFzyuHtmv0FzsPv2v7vWIfQQvX+x0Aw2hjETkcqGm3NyBNknoXIOoRXSW8f79WOgHM1D9B4zQmGRJUAu/XOwFDl/1sqf60m5EhW5/8CPO4vY4TT8Wx58WMuMvpbYQOs0KZjgjdS/2eEtn8DnZ99VJLhP4s6Ij92nGOgRyNGgdm3SH5kTg9jwFW77e3qiD/gUJHS4KLSX1SUEfEUfqJTMH1oFXV9qdbJwImsyPvNvLckpwizy9EKB7uiy32/p3zYshzS61t6Xg6p17fgvFGC6/Zf+xqLhZmepi/VpKHpd6SV2NPHsoTCr47j6V7j9Brot8JvWJ3htaCWlaCU0ZSX0qBMlX5Is8n8KfLQmikMk6xCoqQ8uHMwadEwGbaF7j9bEBceD+3ENqEnGmJ305rSoSK8ROz+Z4xTzOvy8GpFBJdI/Hs9Z99MGRs3OkzR85NR7kXX9Xh4yw8y7DzLj4Iz4pJXunxK79nn5lw1qdROj346kv3KDGK7cx8bbImH4mgoGFzMgRxWSFZXqaSG5EglX7ojT0wanRFH5gQqbfjsCNbgSTDR2tkhOsENun+k2n+HAE67Z9IgSBPIWbhVVpYLv5w85uXr5x7mDXqtndyDE5yCaxguqVDca/ok8Laf9mDT1BnfUtF1d/ZwiVXxLJgXHt+x2Tb/EwiEtLnr/+MCqG0f1JW93lnmpgXRcOpHpCMmHPzmuQp3/dU/fho1YO3UuHscULR47n4/DCJhCdeJ9ARY/rxQ8QcSJy89/AkS/KYU0+HneCT6M5IAOHLoBdL7DTKoDgQi377V1BhOYF+2+nM54QFFxwssbG33g/jCzqQrOYLrVAYd1dPkpOZGYGeKK9DMNdLw8DDGFxwkHA0uwtt5ZwqSIjlwvLg+FW3Jk/XuaHhyXcFlk2PL3qkdHSsnaPtmW1hCS+orUiEkfEipQ7T5Np2YYDHoKmP8uWR7PGLxUh25/UWhFhzmtQBqQ/V/FGmqVPBr0kV5+Jul5ee7UPhUP7Ens8vyJIjfuTDr9QM4fqJqYNw2C74ukwy86AzbEsc7tqY5kXcdNufZFNdQ/Tucsinqw8qOK+wdwXIAeZBMFQh2Eubfaj+FfQ0eoXLLzTzRWaEx1Oa9+d74cdRJEG7DYT62DvA1on3pqO2lwhQHtva5GDdHIpyI7zxyGu5EqQkqqH6Lyer0DvLzwrudG7jewbL/IeP3Tn6AoR5NnEKKzWO4BnSlA49xr3le6fuwEevfAuhHtEAAdWGXrK/pmWV2vPDmD4Obe9lrxTP/R/ujl8qrYPsHvtEx/Jdq9iaSeOHPckm6v8bwIEqmyAE+raAKBByc6ugIiqByUx70K5aV2X6rXiuElwWbqNjpDWMW40TnDh5woNSYCqBGZJd4DKB7I+huT5qCDVKMNS3emgla/ZjSmkXQteRULW1qmeU45dMKxqpN3LBbMA+orKiO640/ajod47llXdAyEMmU7xP12eTPuglfMOF+121NHv3sC9jUPw3VaoJxo5aprwxsHQ6hGuTfJBdKy9VUG7NZMKm9ZUtxw44/lpuezGuEhgJmM6cyC6EuuhG//D5sx6lOFyxYxMqxQz0Zm2n5W+eKmy2DTU52+qI7RVTGCuQnMBGZN4IlLVvdAWBP1LDLjNCDgORqwQb1NrsZb2GH15v1W3uoD4Pt1wxYslFz/dlYzPXksfpx9KLr/yElg9Lc0VtHSoo0aJp0d0i0n3gCw3W0bG4DL3CHbx33vSnXnA1Ri9E5vEaWB3gvCIDkO/T8T5b8O6kDzy78TjWImL1pE2pcol/bEeeVzD+/5vk4+abjDfM+Jbh65rjaubsX82KeQI7gPQaluH/zibuKXJWrNYMEqLXPpotrGovZZOA/ny3f2JPNS3a8N8MFHPQaM0aunMmzMhI7iAHL6LHNd+xABy4LyDY/0bMCYA6ZPMcWsYMYIPwBk2eHofxwEyCZWogF9MDNmkL0EB2sGUwIH+BAZYCW0yVWs3sQDeApnUwbpCUKTqYAZ7wgfjQrsNknCCGzMdAsEMTzc1bwSjW86Vjw2uClFi7hL0FnSdlAnYcA0/QL3a1GNxs6jsAd0l4gjmkVU88aC9p/vtHofuGuTun4ceUWJgLkxicIMULgj733/g6ZVN2EZJckYbbeycfvmvkNL/YsZN/Yvh1O/pVg1wkLjdsbMfIgOzQx+ssraBHiNx82fgPXgLCyauBG5hVuDYHs+pY3hXGFXR1Ru+LvsMIC1fhjbx8Pa7nGST5JTrnG0KwacdPaB77vyKoD1dbfVYlgv5lCenUKzzaK4ng7ZAxXoFYCpFeZ8JnT5zEfZGNkQ1wJXEL0aQyHkXbkq1SRyDOI3qVLT1eUgdT6AGr8KMAu6NDSJaZQoJABKkuqyOCSnGLlj2p0HKoWn4+txXCFTfYeiK+i9LObLRuPX+3Ckk8XL/uguapnIYmjJUpjA4hcAx1TDen8aGUvZQaY+1l/wdHIbyiWKUDt8G29Lp3cyGLbRQ/1XI+okteA0rlgqY6O9zZyhSImP4zquHL7GnJo3MpDhXitJm8cAUPFVmn0+AidWm7aE/9rsFCiFQhBjFY6eox1EKRYAY/5YhODwJY8i/xxm1C+Kf8MaSvTFYkU1WIvOlnxT7YLv0pzTDrfXWsVh5iCIWGuv/LeWwUFO2SF21tvmptECznjvOTF6cJ8UVOaSHaA1kD7Ru9Dv3G4c+dV+xMPYzH9uptPYew4Pg8+J2DLO/4TeGK1dPoUhD9kfXyGcC+xNhmnrdC/Py9/6H8/U3MYBBx4fDhnjr6GmEMkBLvc/kbIqXVoYDy7A4homl9XcUYio2x0lKjFP66ZXZAGLwjBirhdCl9YxwUssQIP8kdXw5elEt1ByV+gCssZ/1tOdwdGgWfzwCZ+ZQ2hdAv+jQVWkVw4jvcX/vmAI7NgHLWkS9ubHM6ef2EXwQqy+G9RVPjCUPzpQz0LQmkscXnMpCk/zUgV5uGfQdPMAbU6U46PzJmC+TnKljFTTahHjEyZlnUYTUltHFZYZbTRe4WEWwi/VEOYUMlXwI3pZ23umLeRQrMNZ3sQ3c6xjWQDeFaLhJlyakPu//3z+Kaqp+j5d7zxXoDn//jw3XRJyzHdl03GfJE/Z7EfBggITh7zYOZXn0fOKbJsJTVO0TqlpZeVfAuoLTNh4pHwl1m9qSAPBRZ2/XU3PxuePmq7ieHUrFe12b/x39i0sUEIOXsxMCHs8E0r97Yyt9E4DjIryZiONtw62B8yTdYJdrz293wfiCCPggw44BRTkH0Bd5rHkYMeWIk2CKt4BHFaXvhfBiz59NUQGbrwcfp5FJXL8/mU4Qu70zkumQBW0PogsYZiCm5vZyeUHObtMaDB/U1utt3rQ07nikc1qBG+yY2qSk+tVkHKi6dpy3Ku2WAQbTjOM1cdeeyXNn3x2CX/eMO02ox6KV/poez77USnuqWyI/9zdyU/BYY/MFk/10bib9NUDUnCdxlP3X5im4P8lEcmtjO8HZ95/ynCNswTqxk8ac6MRqLPnphNEGlkl0phz8k6Ptu6DGH0bWh459e4IRwE1n3GSamhm+ux+na6uY9aAAl6ZXCBlMQo/4G6IVpTJUQlw87cjvsRX+Zy5d/ShieFalPAqkWtiaipTK3mG49IzqMqHkzynLLtxh20yDo8xC/vVtyezNCGz4VcLUa6XqMtMpwmOzJpAosxOKXgMV0KRW+pj+lf+BtP1NjTcEfZtJUROCkFpfan0cgB6DNBfG21CroaXTpYnfS0opwTfa6xE1tVlRTuZEkXf2ZiLX/yavgowzzMEX6prVtYm1Jz+2TJugSBgr2XQ5T+MFdeIZEdq5J+JH91CnjG2qIjBclbv4FXcoRv18NAD4jdGCvRF6/p/DbSyazvFb/TpzsIRGNPF5BsOLeAOtub3MW2W5ERPwbMLajBe5L+PdL+5oeccR3+peH4AVhLJsOoNAd/xsF+Se6ZW/0X/NGMUqeYzk8h47Cxt4u9N4fCRvlkaDK/6IHKTsGgT1wr4UVxcUc5FVYtU9zJmOGf4AyHLRsSTnsfQhMvmvzAmOEMW3zj5/rjIAYr0mShs8CDkCQJhQ41sEvzI1gWpIjXSRzgt1WwCzOQbQp/hAxxcIfifIGrxhI5xBLekVfLiZbycUmvWSvqqKuPz3C+OqegypxWHPG6GSyPjcORIycTYjn2Uv5xttNxE9PjJpyvTCpJlO5yRhlv/gVaCUdoY15kVLekfjpyTZfVEINlX7JiKTOq4XOIVrnpM5Ou/CNr99GgmmSfv+af67AwkW9KHFUTRXdloWm8+a5pGIpsNQgHZBG3IewzOxSagwlggkNDQqMEic8UdJFfJDQh5ygdVivomfTF/oYIXLDM9wKsKSuZ0USsxBp2qYhrcP4CyKyD3pPFbMffuNe5YlCikA6qU04xV9vx9lhVpthGMvqVRXqAJ7HilBFSdsJkvS1vHSyOMK5xLaXmwOfttOXa5GjzuDjSp/fPpBatA4+SE+LGYGcWiT6aS1lTZIbmTgtWDIrniTz4pTFveMEzwaYgE0A0NuIQyL2iis7bz1yHPtQPxE4ELntdjnaCZeIe0wQnuUwLD2NCbIis72w2wm0demTLBntyjDrXKEJb2aMnzCj0ICesl0Onz83aLlJ4tybkgyPP1xgI2J9UPOzGaczNl58cT6XOi0kywZLUPnK56jE0Xqvs/V6nE5Ph+owTYAbiH2xEEvGJpzPB2wN+NXdyqQrf35xpBtGUe/52rcpeWePtd6Iy+NkIIa0gFYzP6xWL9Yn04prhVwvxf7UVpeiB4x1DU6VEF39GqObqQ06iRcfaIktJwwFxi3g9ynBHr1jAe5w/hZXJmcZr6PyhSTvWYufBQ4OWR0cJE499XcpJfsMqONClqx0WPKt5Ld4+i7bOhmS4ikE/g6XDCwtoA3tdfpjxD0zQmBRiBGWWYfZQVASdaZd5RcZFyKoMaRBEF6gIXLVOrPndVQxejTZV64ss8Bj2a4bXxwTy+sBN5AxDAocrXWS/VbjapaebSNKRFavPZr+tyvosiW/przMnu4OoM6u00G6nkkYmXCHTq4Lx5qt7LO0XXdZ247Wd/CWIARboJNVDzfsyD+LXz0xcofoC43kuMG4rHKsz3mI/O4Gb+pavtAX4V7LqmtjUvITpnWlX9NIFzEuFFW4eMq+L3+YnUwDzqJZnxxhFXF54CP7ahiVf0FswjmsCQ/K9Gn+Af6z7rMNj74xdliGx3/NGFKw/ZMDL5d8vPHxGAgHL2sBEcrGeakAmGmi4BY3su3mQkDcNRUiyoX5jZf6Fjcf0c/DSq80cGBLr42D5LZ9BiYoUAjm5aWQfiA7WWj/Kjx1+oeP4j1aafuwNO+EJx93s+M5A079YHKa//7WjUST6cIDxLwXHHSVXD5wD6iK0Ofw62Do3/RuQoDyvR/Pob8Mw99sg7PGScGQvv+ocNdEVbPeitp02edYXGlGg4xmVO8jv4sLEYVs+e2034wBss/uS1AQ+ux0qDUJu3DLsCJO8VdhaxxaiT4CSOWGgDtwt8oQs7JU92PQL9CskZadCt4EBRkQXgB37muuxtpRRPdYGCbAxc+DgXgy7xSHC6SVnSD3uJKALpf8LTVuaEvWTQYfeTrCXzA/cCx5j2DcPfu0d/cf9m7eYCtvr7ORsghHJGpBe8oToDDI8RKP3drPaLCeqz4uLt0W4ki9B2GQquMhOgl+EAYYXtRSpeBjDTytlS2jp/UVKEAIibgt/WR/a4cYT/rzic61eQSaMuvGVDc/8J/ekXZKHTh7lnjqji5pBMfgHEUlP6A75oD/3dBYBA39pKALk8+qyy0cBZIjoREiNACthb1CxGpYrXlhPABvxFURA6Ls92q1c0zXZST4az84akG7GpCtCPXMeCiNdhyW3z1Mj97yVzTakA1oAC3E2sf+CdTHo6LENphlOJmhxrCT3A0cgfTWMLQ1P68tOl9bWUoVyHAOXeLYdlJcrVRWe+0aMPdGjmJWdmPxl8UknjYAVglbaWO2ksqD5wOBKImeQ+Rsv54bqI+rhsyyz54nTcXiFcrRxo0vyJQSiDOYXc+h39xP4/7PA+e6e6Aw2Ga8sEZjbTDveGV91YhOVlHa3e7sNTDJJz0rS1+oE62udQtNANw0KekYEx55wTQYUgWUrvXSC0VWiXea9bOu6iNUKJM9egyYDkIQyMuqrWDjYAMhbQIxzXcKU/S6Oh+pcWDXSBfAlMWQpcFiXViHgRTQ0+JdSY3igWBkoOxk37pntt3JQlmBeA0psT5MqASp2X1tL47ixm9Du2Tx8cCsibYDh8GI6op3+trY7JOSWu2FJD4xMCYKmu1nEsfO8HJRgKtl6vrrsU+jSYho8dBO4/FOjjkdTENSo7tFKg6M0jDzF3hOgh6JxwaQ187HQsvGgAHkQRNEtpsHCOu/RBQFuakk5lIZPBSugr3Smyyobhgp1DSFIWIumW+mkQbiq4MHkPKXahs772zgGDXPbb7HZhbsng+OaHBsDE4wLDxK+rDwP1UpOXQgY9x3HhJbgPlxJbE1o3bK+mgkhXdO3C8lTbxQLPvy38LNWbwGgpKdb+KfqbgHworubJkDnqG88FWfDZPSVznNHxqh2eLq0XfK6pxJhrMLei5U9THdcAt3Ok6MKICh+tm+ht53pgtMpe7mFU3SUmxnt38byyigP4EffBqRxr9FnizB0u96LzfZvk+fSkcCXSxXli+EnGbedFV9WyqR9RmNLF0UDeoGl2N0IhL4xu1jiX2jB3QvZaOCgjMsOQIsaPzIv9gDQDKLDosefmQbACxw/AFsBP3CXP35ExFoAgMzHDwfFHYHInDCRgMCo02ARKAxBityXsYJvu0M8bJDPGrj0h4Xy5DWAxRIXxnoG1kYenCwHqWSA12z465c8pwvkBsLf6gKOdKX/xC7wwRb/grNvpkZIFP/JY4CfHrhaEfwpapA5XaIEhAmDc8hglqoG/kljDwefW8mqD7ePZmoY1OhsA5e6hg43YUISyCFKDRSAiEaqXKaccXIP8fMnAGWqQZg0G3mGpHWtHOqAM3JbjOoMyCwKM60O4oQjkNXXGSdEoRsSZHGpDZQr1hDUwuII4ogI4481bbwMQ4Dm2kGw3NAiSnoYrIiWMSpYxMpAFShit5/RgrPxCH5gmLuA/GXJCrmCkDsfgg4OrgCBf2kucFB7JsSlHkF11yEkH1BBdiM44AFi4O8Z7KUkas+IeFJ+qPLcPRpvIhk7Tk3M5Mh0O8T7xkPVK/v/eysfaW7RvFlrhzNnCBa7vA7Sts1EKM7ybwx57s5mOhJ/kPdMKCXpcGiGM+MAaHp59sc0FEA2YwR7a3J9pi9mtFm2rkY9LQxc17G3yNg82u3FOVEwhisqH/TNUKxWtXcat4fc77OIzInfUVPueIXfpB7e7vPcTzxmkkwQh27oM1XANravw0s3Z7nbUxkb2n4U9boCxnbgu4RnTZ/l7kc7Pn/CDKI/0po6dDXBb3BYH09MZl8PriL+bYzaNdG/88h6OTyhbv3xywDK3s5y/6ACtLZ/B591driRGzoW2n9rjx/7k/wUyKOF+xE32QR8vq1ew4lXIml/Hp9mwmkAxOw7Tk31oSRQf/Rzf/h/bkquwCoHKhSzK+4SGrUDz0+WiTSc2IIpt1vjBLBvDshSYqm5MqGiGQGg7PBx6zjsi1Z1QJBAynSVk674m4xASQlVA2JE2i1iwb+FLC/MbrHwSCSqm2DnkSn4kxzFPgdXQ8MItbO4uBMGOiNUAmNghUtoaNun5X3/3L+i0DxIStf+dRbFfbX/jT6r+S9jYpQYK2CkqdRqY4ynROuJmLRy5fPGGDXFM/PZsl5DLBuPEUqLUwLc0Pj1gFxQE3I3m++/rR8Wcf6VxphbJ6MqmRTV+DsDETr45qb9rPALMxLXtwFneYClfdAmngIqLRL+Rsw0LYUm8o1TDUyZ90l0yOWxCXojZlobVMrLmKB9K2/8u1cFi1A3gpEy4piPBwpdDF4u5TrG4+HLFI2YjoNrUwJPWBulxxb8MRsX5Gu8O7534ck/K1ntmbXXHGEBt19dH2X/1WvZfqvmAGLjmjX0/tkXwb+zP0HGQsNuWWLYvY2Gv1Sw7JufupmlvItwjA2IrIHADxP7bAPYg6Ikt88702Xj9zjAemZG0HVqgAuU5oUAwIggLfoOlvjZzKMplgMkBMmHIAnyAazFGESxXUA0pdQEadg+8u9ywgz+qqroP5H+/pERFLM8rvFQ0W/gIKWuxmE1nOiz40SnwRsdd5ygBG560DdjpGxgZwfPkt76nR4gMgp1plv7OXrphkUiwPFTkLCZ/SElbOZIISZY51ABCdTNwRJ6W6gApUC2KDCuwtjkSUIIF/MI0BRfxy4hEVTpx/5KBnoM/wq7PuZ0g9TgX4UeYwkW488N/yrryHaT8dgKDmG3B9wkhE9IB+Cj1QLXQnTaMSvVHV0yGT08U+oEPOg4T+dyX7nvw7T8D7usLJGDmcskvwqMsWN+jOAaf/ueKsI8tQAQUZkFb6Gc617B9U/rzCuSVWhV9vlgyxFYr5bGlhgHJeMylj7JZ3csjlTh446VRtsuYX+46fCXMWFP3u5tY/yPO38JX6AHGUg55DW2XGgTpr498KcoAgmyg7WeD8+QeolMXPz5M50XW4mUfW7oXE8vn0L643XZNMHaJySB4gPRMmAG0lvD4UF47LjGMJjpoSXKmHsfHDK31ZvP/ZHuBkccQ2B6pANJ/iVi8ZNZcLn9hRQ1JDdzp1JXTUextgDUUCaxLDeY6kvuPrQJh/8OsBBYgCLQ629CPCoF/fILbWrcWsCW0zHRK1dCc5LvvJC9oUdu86VT3WIaKsESgbHfqphr8o34Zzc5/KVre/hrTNHT8I/UfkpkYpTSxmOE2h43bG3R6PtKvlTZhIeKjqTNJoB8H4k2aRpYWUilEv/02WgaPnlIpxL/VNowAai0abXhT83kX+hRizLBo6hxX9rCwKS6i6PHLyrX0VazWEbVABEyb+HhoVXRjYYPYzI8UCTxDxudIU264YXRoF1BgRGCXGABFj0NeIEJIVGK4Be6XRaHOwNcMCjT9h1gsiIpC16u7YCGLHPOD9+kqNeK7OjofdlXHMC8H6VK+490vlwChFvBERoaEHoFc3WQPwyLWLrs8/cVf2nbLQRKtCkwi4qdWS9BYOYFQ732jMfC22//SFkyddwDsXAKv4L9QWeY3uJwPX7KQwhFZKgY3jEnj+GLyhxzhTDQTb+TiiprzrChW/BXAPnLD5YezgV75+L8t/CEn+4rneAh/TbdzgTLUDk1Bqxz6mLWl7oXPJXPat47nErest07lg3WzLvlRYpmLCn18SXBdCNU9R49mD86zt5zcFeg8D9gnTrI7AUP19Hpvh+zVSKcdlWuLx3/KTPwd3/Y2oGBI+/49VLINvwFfypD4T93A179k+EBnxHknnCAnT6Ln9F1kZv8dWDDgoYiPFPiAyb85+WXjJRX/LYNt42ZvcSZKXmQ3f/InPXLxX0OgadGEcYTpsZ+Sbtp5gUaIq4L1fAxwvXAfTfakylMHF8QdgK9tSEpMGsjLTSFXnPf8Q1dgY4qyGkaebL5TvM06QK9mrX3lLkGl81uE/1hM9+kNQAjx1SB07n859Pp4N9jomiIo8z6Je+dg+TgBDTpQo0Rxcc6Xb991pKwbQDOc0TyevE9PhXtA1tbi/aIlegZdj5iqP7M8UYNRa++019pNr7LL7q2HsOHS3QafOCfUkH++ut/SwXbQlVHeWzFl5ebO777RM3yGiRDlPz1YeCbQykgdBbSuBtgCVCOeYHgs6K+cOHIgZKaPHSivr9KRcOM/NYRdKJDP1sMnzgGEmySpdsZO4u5T87pFZUIoutY8idb7jX/+baOGSJ8R8vi+XEAEQ0m/A3O8sd6PlQ3ALP7HvjYnXW9Ofv3mZ2ji+5DYNMNvSZLHJH7HdPSN2zCiQIkBYBQnurZxc43A5TfBljJI6YSf4V4SXo3e6+8Z74kP/UcbR/5iU8D/7gE6YYfyjW8CsheAYzWgeoBCRWJdXFJxU0XYpzabiWw4JSNhq6WxlpF6BDK5hIKQN5pF9w5vlaJ7wQGHUEG++1vkPcDg5hYwmqaEmZXL0dvWwYUaFEHGLadkLbI/+2/IBdvXwSntDahIiDs0JQZVpHm8O/zBeGZ7hVGHczbWd16Vh+X0p6CreFT7by5afc3Brq8jFEVZ22uMOPTFSX4idezCRSuCVlnN25L7CCX5rptCW5x40HZNohMs3L1HJTGiv6KxsTFGX431AV+oVR9+F80iDqmztBRtCHAeKEKRqBajLe5YV30SHWIBIz/I1r9Arl0x0LgjwO0OlmbkFlgQ3caGJ4lNnTczY1WVCxiJiDtkt/jmUPXBfFyVj4J8WJ9M/mjg2wjgPFCPYz1W6WMYQxvjWY+n3OSAsceQlc4DuQEmjnp5NbG/CICtzm5UviaLuhQDuvQFbRr9tQFe3Cxwphx6rohocsolF0Sb74O0WG2EfCoUif6uV0r5KOfi6jH2X5Q3HDQA+dC9cMkziDohXzBqCsYVcZwLlj4fL8dRK8rjDqFIH03EsXqVOS+LdajJdfasPQ9PwD7gyUzsDCIbg+yqRTQeLKX2NGYtKgPtAOHd5rhYIPfZgAokVNFmk0vC7XEH4WeVRdhrxh1XeKI3iTD6wJH7jrdX2wx/6yFmoGaxLTfvd5kzyGJ3HR82Vg76ChrBOqiUFgjSPgE7+11UCoMTnL7Ooby4VSotki+Xd7+svHRcqdlTJ4ZqBPsT0uIgPwX61kz/4hp3S+lg+b5c2QkF2qXrZWfNQKzc4wInWTZpbcm7BYFaakO91fTXgVsbH08th911ffolKdxeHPb28hzPtj1dcO9fzuuM9ePqa/vZ4nuaaQL3ZOVA6KU9KImY/mspxcJKNcF7oDNQGrBXLc0JAMZV5DWB35/hEYpN7dcXYLcn0Vwr55G9CvESGQ3W96sEsPN+OYvbTBO9e7c/tmamK5y8xvHUYwjmGorPkFRWh9YeJXpPORXSX7uqlPVrxv4UBF/XvmpEvkXHSS4Mg6oGp+f3gXlv0jJX7wEAuoemYdPQFbrUysVvKq4J+YUnb/OCJriQX2vPNuA1nTHmyX/kTgBoajkbHX24wKMrZ3QKomIKD+CDHBRQuIKUlNOx1ZSKRG+qkzBl2DRE5GPxxD893pFMQa60A80a/Eyk7vDAOEmHEBH6BW9CW+Eib2ajlh6xgcGzlkgUCv0ehZ/gk5QJstCgZ3/ultNVQYqfN16DAfwFb80uIGAID0FVB9avAwJ9JviAI7YC3rXm1RU4YMjZN9lcf9fVYqbYWGDgLOuw4ZRDY0G6XMzxFhvN4q3pQ9uqRWObrNy9jSkCOlY0rxo7G0C16RxSN0Y5lLlTeN9xKLwTdFnUX99F9ZgwjSEOkBbENDG26jt/kkSu0vSVSdLQ3riEI2jv096ZkdPoQ9GuA8I4pBkUxyCSZafdlxXZMBa0NDJXKHH4WgWgoQnEaCnVXGFBvYAYfFZfG+2GMOBOfVp8C4qv+sxactUnJwCXjrs5qasuY8Ov6aJ7z8gFOc4gvGXIR2Pa0jCH1Pvtg5Rhd/JghEXgicF8fnqJT20PWq/G+Ey6tVZLc6W8D+LY6txd6/+mNYoFAmYaheSp9biXX7dE7vV/QhzqZBA92iJZqBOGwOcHT8aoDYhRDiKJ2InwlfQ6chSjEgHmqLosKIDztOJ7SMAUkFM/iTt8dclw4OLLmuJFmhUcaPSbNTRL5IVE438TM1kwpVt5vqjr2tgzwh9gZcUF1jpaxdCscqaNOE5u/31pry+G91G1hx0jzdqjfHyg2oOrpS55q4XwhNzyj4IAmPbddkTuMhtF6+CVh41EVTGYRp6cTjdtAl1Lhc6Urtny5Nuymp50x1fa7SmGxsH1taC1scVl7irgArAwG5mYIK3e4EjKHoETckn4msri3IQMwlkuCMVXkImcaonJpXo+mLOJ3ialFWSXluqlutbGMUp7t5SJSu9iASVaheZnQhxSCSpw3F6sENhXLiFj4iIjjvraZAMPl31LRhYbnyopO0KFPalaogLDs7R1ICxh448OnED+Ck3XXO4b/ekUEAZv05tuyxtVyl/bYLF28c/ZOTpmK6HpeGN8++peq/HqvltjCf1vvlvAhh2r9fl976CuECG/ZUk8ZMHcAAbKLKomdUNYGW98HjBgccNmqIkG2xphCHmTY8IEOtklQ4U60xVQQHz8G1rdyJZ2bnW6dPuDNnosCxdU5NAWcjEaH2B06yhpoM6ZWTIgOHP8On4a7ISjo7BJkvhFOS0P4ixupYdVdpW0oGGnNnT0KYnZ/kMgjXLLzn7OR3BqlhbMEcFjdLVK9p+9+Yu+TDziAfEbY8bkno+Wz2o7/zR+TX/xIu+8nTJkhMXaJllaZuuJr8MqQTQbxA8ntPNI1ZVr4bw+mPEqff/Ni0vLS/xOO9OgU8I5E2IF41d4fPm625tWOTrTAgbDPV9y/kJT+/lBmcxRxsZWUewZO51c+YhwQx06FQl1zcXmcFacYtQBDLr2mOHt7iFzvg6iZBh5oIzIUvdxxboF/x8OjLd8WY81iZ8JsUpm91FQt+XRgevS3JSk4PUfL61bku7ppjXKyAcrBXXtWYcpo7XsmapAAp/ZUzB33qhHVUAviMGhAouKEzua8soMdfwdU3nZFtFkOcc5Em7sqzAilxfVng8Y0+NBx+qCTS8G3L/8LGsVMiIxTJRYVxi4c+/Bsk5Imn98NAxVCfLazYIKydQPOHMwVAZbGEGpEBxbRWPpKtOTcJq4KdxNc+hnkE6Ay5RZ8u9lBW3mpkayv5xprtChECXHhBPTjmUaoghA3h3e6BDq746ltDIHweVoJIOd/enNhtbsJDWC3yGcUebZA8wvtVrlYm1LD/tKLQzj6/KujtLvS2p2lRJp1RHM5R2ORxu4GaNjDl9bS3OQhnH1ibD+ORB/gCCmOqTdDGvo2PLA/V6OQ/6hLPw7mzDW3lZGcJrpipG+67y3P2GfLe5C1zIi4U87XfKvpVj8dq30TICOojE5GPjSlmnB6tio0NPzXMYQ0swpNUvxbZrhZytD0/1EGqTt/VLGNWFKXwNVGFS+gsYKHaJzfiECb+nBreWa/l2hy2aFwznyBe9VvKLvDvdmbWzXtz5TSxM8sFVh2nEVWh0SgQzMNFRDuGvBxosxS4wdG+MrglTO0ITBibyQXEJZWaY+WqnDlEHGr1XW1I3PkkWoYZPGTJhJ+PwOPlYYUwnjVYm02V36uHjd+y8ZovWhqi+89kDKo5j53/wFnYbBUsvNwxQ0sB1OwrX+m2zpIrLhRK96jo0Qs/t7FPEkdinEZO0vnS5EaAnjrmETkYgJJ0bZqKhC+B6c7GSuK4UWzuHZJ0ix+BXs7QqpFHP/0oAhetYRpsxSvkOsEcpgN/bJizoNODaxAedQb0NcicM0bPEnUImZ6bf7UKaOBFueyFS6vAVAuxo49tO5GKYRmG+kpWSYNFxGd6Dw0bvcOn8A6KDApLUTUUGrPLWYt1qRAJCYVMhiHBoV6cCGUgwdxB6Wyvc/IUnc4a4o1lPwg+baE8nKOhOdHjVGZXKMOHsaWUtxzLsXMKN1I2AsumuZC4uFn2GBsVelRwT7tYmmJMqQA75eUXW+9i5WEZsp6WkW7bX4loSWOwqkwsH+SHzbMkYZrs+734HPqPXTltMR/cNNed6n27tOvx0k6W+XOEKjEaSW7vCgxEO4wB4ao0aGo4/oFOE6cA2lEJNWDL4fAyskLYM0znwfeeOuISeWXLzgJc/2sUl/lj+XunC4yXZXqJPydaTok6db6B1jfcNltOwR5PxVrlfxGjkCFJD0mKQq3duzbqZP6C9ozv3hrZXUKuwtIoMvr9fvbz35rN8WLsiPqZDsFHmMs1bBR4RcVD2MlKan8KztjXvxOqcM0oZBh04ZFpl0WPolC6AiLmRG8eLLdegQ8p4vV8kMlDIQQxauU/Qwssc+W3wXRcyOXDMkUSnOhZOplUGVDEpySO6uQYvzyMnnOCbgthG0g1EYcIpCcKsTTKJoqOOQJ5Q6OnJqZvcpM0WkBN5shubC8ACXqILdAmSHz+h8xq/Ai6qrq9jmIEHjpwETThefDtg8cbBkQ+JUs8mx430SiC423DtgcOyuBth6lX4/2d7fFEZPfgAcLSOBeRlkzPaOvWfAbtiozBrCtxuIqv8r+dR0FVW2b2+Hfz/N83zL7a8yS/T13QobOuViJDYVSxoBEZjYAABxvWEyC912UQQIIcPAYmiSC5G/pUx0Xkoiifg8kLwpQigw05sYTT/rnmNRmJ2905xfHCHSxqg5BeHa4sCSSa0LSAE2dDmjY78QqKN4/JS73ENliXU8ruYHzH5gcFDQ9ChhN3AFv9RfmHTpkNi/LJTnEOLzh3E/Y4S5AtVVkVGnvpL5evhivRyFIG7ADAwOaMGWn2BTrXqhp6oGAGJdJK+qIPGPJAQ9cPYJhTKCNTAMTZeWfkUO+gL+e/S8DhS3O3Y61c53AJrgQnHVhYNxw32230h5hZT2ClgdlvnCdvlJJcGIfnrp0d4GCVLNH2W51xLfjoU/jSL1ZSdwBlrREt4cERgvfXAEQIs1yHABCqJNkus0NtYup254+pINJ/upsIYMMQiASTbkfMZcAyvcchfmcDpoFmr6M3cSC1NF9kXJyXHIoTlnRiLPpFOaW3NFlEOqDAtGwb6SrssuIwd1eOBeH3nX8VFcOzQDLclzDbs60E3Pmc3YkoO0xj+VV8ERweNnpTJbvCS6LSwIZReKPdZfl4N040u/AsvFMcPkB0ihpLtHn3G0VZGMwhd6bDO0OOFAb+zaY77dhZsgPLQoKMhk5Twgcp7QlkWMqceZp78sHJg2vVMWiqAVMTAIyKIbI1QcYUP1AwV/pSHv4s4+QsDITxyKITHogcWTUYQxXbHw+CbsGgPm/zDgodIeazFjjqDiDDBoB3QYV8QU/Qn+QmDhtAcIcGzLoDebG9glP/cSibGUYdHEpkI3QKMuo0okk2zrXG36nEGtiqPYKlw3KHg/CwZQESQytAjMWG1Rlo/HwZHddHavBT9ymya4w4PJqBPREApTSslqGinb2U3m/pZfrM5WcvFsHQInmFyoVV+BjZDGL7kYw9+LUkKwGBllsa5Iq8yIPL3gc6YMM3wn5l76QnvO5B+X42wD2Q3uWfZuDxAD1i2u7QMCJ+tUSqaiJ2KdEiOPDneXG9C3rZuLIaQ/RmgKcrS9RY7EBykK3g7D3kUcDHEkuhvowLOKKpJxqM08pMn/jFrhgeV8znqFZKHSIrgZHrDEaCjCGTIigAl+ORDquQnOPLDZLgYDhAdY+Mln2rgTwdX9qaDlSWtEe6NfICOKaJ+Vga0RnTQWDNHllhMJsty3aVp5onq0jI51Y6t9v/fP02sNQSCV8O1zGR9jwR9t45dsHYOJT9l9I07MX8MOwaf5k9vtGrFFtUjtkbBeOpKvNyx99rhbXiY2ExD0hvzxFLxabd93V1xuoJmTNGJSz2bL0Vg1giVrtb+5VmVSbehWtcQRUyyos8l9e3ZvCQVAbNMTn8ej+31M+T8QKrelmy56HDSjG4eajgy7uaVGR6ZTfiuuecVrB+Bb65bgSzAEWqxlxwX/LUfqKFfOSS+cmJvcSXCX5vvcUiSe3uxSxU4obML/0ZCMRyIcDxyiMXpJaV6APw9URKqtiLPi+BxRQXBScj9tqRmCcl+USJy6rHMKI31vnsv59zY/ILTGnRoiUxwzfCW/J1aWifqJdli0OFJLEs8HTubv8UTiPaFAktireq6ey9GYJ9R557otGgbL+5Ie7rUNHaG1/oSOiU1o/zgn9HoStDNUfjWwzFsqTMdv+a2iK51bL5+uJHYk84vRHT7OnOURYgj9ZvVuY0G0afMnoRKotp8Cbw1IdrNMlIN/PBypakVl0qUGTAgMD6cCWMUTIGSmGRYOoczSTh1nkSHa0NmPGAuYUiDkOHAHgmW1kiKjsVRcBoGesPf5Aw7rJ91P3gL5mq2GLS7lFYERUfldomEwIKNczF7XSmj9Dtf8Y7iXQcyQ7qUnXlOc8DHFYpLerCOwTzdDM8MwNJbfyMH4X9uJjsQoGikeYuEUT8PdIjLS0gx3bPzlMZ0C88DPeqnQx5XYGtIA8b1Cmjd+gkRU5EGkLvFnpzwCC3wJYhrAQs6rf8K9hCzYYO07fOO88FrfQy5jh1t24JyB1fiLT2KlKdHtTPQ1b7pxO76O0XDpOJljEAIXhCz6x2c9huwJm0Mh3cxkaRXMZhlT8eNtWddL/aefVc8eOO7NuHZSrutECH6rngvvlyrg4LrxLKfg/FihsKjxxyIByuWCaHd78doSG6E4I4qZvpnV+6ArQOD1oUyDFQjmmDy39EW62Fm9zbeUUZHTuGdsQx98hZOsB26jhlrn6cTvH2hUoIMG3+/Zqv/pRDqETDArWEh1MqoRTx5jGY5o5oMU/1j4fVVQBRpppbyTj4OEjetquupo0zr0iWmy/KYDcmYPmHC13UmNub48FYOVvsapXOHNE4yPh4MWkLQVwVJXK6E1IH2Z70uRkU6gRtROZHXgwzGuDAVadapsEEO1kM16s39Ilryyc7z9oHL9nLrEoqjXs81ZZoXxaqG7T7YVfdwVzp/fTEz9jzg1fwcic6k7fxg/RiF70xItzX3waOzO3x1BjpH7D9LcGNKDGO8Wu6UXRBJx1px9ZxQwyRZt17467lWDGtrPFlatcFdBlT3UuPQ32hycDWaBZz7FH3GqLt0KJJM3WK0D7CxuT8PjRsfcBXa0M/wU10tr9ogwcls3fp0BnxihHzidpKngGvL7pMdpQ/vd2iS0Fy5RHHB2e68LJ7XiIu1DCnjaxiRBonwpmWTDdfFfgNz788MMYCqviutrgltrmQ5ja1g2NRJuwP3cL5KdMWB3x+htS7NPwZzZ+gjZ91lzHr3zrG7aCxxwdPuLwMvXsTT/qP/KkN2CQ4d6HEms8Jd+4Xwo2NHgtf3j2kE8/2TQoQOxt/Z59Bt9xDtAr/Tgl0oWuXWVGXR6bzot/Pq4TkIoGAN/qUycC9Cpoj2hZ4E78A07p4dBBT5b5fG4bDE9sTAhv8YHm6mZDjanH7oz8eC+mJ/8SiA7tJ/iynmft4vafM2v0q/Xxrar8hV+MV/BaX736By9OA6Jt519UFEh+O4fW6s1XsuN+YHHOrELk5LCSOGUuXdpQAVuTqrNtXPRv2oJQOAq9EoXck+9kHi7qxo9mYpePXvGPnlW6FdrMtGdb3St+zoPHH+tB0I2NLItxbJqGlzLzHpuVFaiwWKlLThmGWtS9FcTDgfJeaNpl1anityykQhx3uZCr9d66rL1MpOPX70svVjr8V9VMU1AXvx6f78s9p8C61yxfTnfOfgTb5ZY5tSJvzF4TeOLm7P2b1Sq3cirA48uyykUjHLCXrglTevML+UXdnfv2A9PlqOZvp51KFpdogPppj1h8afzS/dz5yrxTnLGUvlj9ADLZWYJEB486LKaX2UFCGKV3x+7ealyqY6mkn12uzE2xvCtu4bvlZNRZsOMYgYdzOlP4Yl1eZFE7Lgexhw0vDH+/qBZAkyDcPONnOGub+9k4C2br6Kb9z17V/+ACXm1aDxd5OSOz7Avlhg07AvALSFFHquJX6NHvgnphaLnzCRe+oGaHmgIRuQ/b67WZkowyMN/tzBPfJlorqpY/6wWnAsuT5Bcynb2nR9xGSlMjVae+u0j31WmOtPHxrVRa0+NbnYqDuGZUwpQzZvK1ZdVNPF8NmaDgcS8RUkStfMzThXc+eqtdW+1yTwNkjsMykX7zC15uC7BFCzPGFMiNZa/L2QqGU6wzH9rMSM0J8Eq/NnO4K8tsK0k33lg6whuI+dounqmBAiGiRWf0sRq/xC9m74icaJLajGqDTSGsfw9JlY0vsH8nHr2jCCNNirc435xWQkz6rEoZFK0/vxwAqUGW5quHaqp+HKgR5JRTmW+KwxBy1E1fqbwevLiqmkj0MmRGFiS0riHCkK87a4UFiJ9NemQPhbkELKyf//3CqaoHrErdwh+3kpZZfKIQot9rqXM+SRQ2qlOk0ajjRRB5OQNB1HLIDixuKI0qh+CQ9dhUJfxAB++9jUN3DMiu2w4Rj1rLBYRL3an1Eqb1jwG1Inn6OFPj1Do8l/RcCGsdfop+GwSSZ5h0g6OivN4lNN3R4mfOi7eq9mCHHOeNwN4e98LWGs4RL2pH7Tz/6rIXXiJ7vav0gAmpBl/FqylMbO7mxNUsN9peJz++5mV47mIwFA8exXMG+LkF4GXlT4Ppxd8BacoJFDq7zOA7vQpGghcsvAIkUVObZgFkwpgeMnlx2ZlPR3zAMghWxJUtxk9NIJ6G3jRuCkkw8DBpZZuwOmhcJN7nsHJJvXnWxw8peL/xb2bNHomv9m/KLgJQzS1eFUT7UoZbZEmmzR1zvS5mXJa/WvLI45pxb6c08vP6o7+iGR/iRbEtV9WrpEhzS4kdvOSBKv/4iTf59hP2WQJymXm5hc3wLCr3oH5dfW28gq0N7Hf0pr032yH3lia7nJrHVWO1TRHhmrcbXXv6C4REIqF9HovJBx3MB90gKTqiIEGabhX7pFv4tXGqg378IvD3s9SmzDJvBntDiv735fpFIoce2fRoXB9/TQyapGFWHLT1/VfCStCj+ItswxjyxC3CvioXsZh43T5+VYdW7UYlXV+U9mDPf219R5HUxTB0bvcGk6Im6rFyNuuNOwvtfhMccfA1HFT8QMkXwZkHhCbGg9oNBDPcFFrj94cUPEPrkwXjVYHzLwsOPJvTyHm7zwqdfPbw74AJPWr+Kihrzhh86yBKOo7L8aK77ImLMuq+YcUJ7J4/fV/NQHtekOmlox4wX/BIDm0DOzEG2DBiP4y8s2/r/QHzlMWK37Fn0R2Ia/HjzJhWde4dfGmzzcl3NttBsbIXSIbd9Ti78sa0PLQYlLzWfTSXj1Qyz4edRMkKfZt2zk+32BfYjv8HOomcbQH7jg7J8/zfzbWEPnOxOdy0FEmK8V2lKZ/7dmtFafAOoFOacau3KXU6dp2UtgoAh9Vk2XS2YC7Z26QMnjezlS05nLR+ejDrrvxk/m5o4WDNhAFxYzlRHvyYoPoPqpCLxpQzRk33UWhup3SNYVLL+W6dv4fS4txmBjKXVxAylYy+blmc09bhCEb5q2kAZH47i2WRmjlSh4kdlzfoeXI0gYGt3kHDVossx1i1le7TLRPOLFjEB58Sw3Do8xI53aCZylq0gJDE2jKHLmRp1n4Xl5vQjOK88Z9AJ5fdisGlATmklIaP/4yYxztVnsMZeh1OGQv5zcEmqYRXLnltTOEEDi7TvqWV4aNQdaFDVuDDgn0LWNSFTAPcWK4Z2sP0WA4Z55jCA8frh8UDxDm+O4MoXn7TqYxGpX2j+AvZcCWDRp323/QkBLHN8jOyc2o88RXZIZuvhBtOV04eLAqEQhruRFEhtEU1v/xQ+bfeTc5GJoZ2XZ8oBe+ZcLfi+snKnu8KNmd+TnH3egLwHgg8fMaHgFNYwc2A4vdEvb3khXEefWoimfcEqe0fGcQcmz/fD6NiO5hjk1cfOvprlNLM9XKONHKRvrOevLWlVR9qX0/7ipsdSLLkhlTwWSRH48TTXljwFAjgkta78bWNhx6IQgGy3qjx9L/rWmP/5KSzv440ePf23gz7/CwopcByLgruzfQdJ+WpXuArlmT0KLnXXOwI8dfX6fDsO86asof/SDf83xD3naJJiTWv1w9qQotQcL7EBGX48mwO/9z4FDRo+uGk3Ajxn/JrgI+22Cjgt1kGey5ZbuIowRI9ahCRgmR1B8pfcNae2TKsaHiVyFJkTvoNGVU4iCkp+kbkIWuQEUCBKwKHGP1CFQ0v7emGhJfYyELvNW6obmT3PIObAxMraLznv8uqAybQrJl4/cMlcUiVwqqnJzlomcvJotxSxRCAM/RzTxzMDKcZKSDErrv9HZo65Elz469PTvQaYvAMHMBwEHlPzOePQIgEly/hK6L34DJ5whl/nuoUiXE5ckDS7xi+YLjPbBiG546fXzO/R1LoCYl8D3USP0JZM4VykZrzMMpETwe5kknDTIJFTwA+xVwNtSB93D/6p/Rn7fGTepD3AQN/S+BtU6hw/nPco5Cpp6l9/Y6HdazEw85O/Ot0uHvf+FNEuS+/RT5UXmTqU9FxUye0bCwUpSTflUWd7xvEojj5WAHmiX7lP92Qd8Bhtw+eUNp/71bENaeQLyMuWKM9nApN6lfK+kfFl09M2wqJsq9pyuk3xEuv8PGpcVnyCXNxoPuWR5OmkuKeZHNP/JeP30Wjz+S3QM9rJKI2e87lWfjb3uBnVRjUG/UrW+ds6kUioD5iVTcqZcUhy5xA8eZFnx213STvUxU5tjM51+5hhFjyX/eWQ03Ym51s+64faYiaVpVfOHaqBRCXzGVDkmmNRIRHm1qUV48L+68Cxkvmb9QkLifqKCFPYGnH+fMpwvPJCRknPAxB9KHgQDf0pCMuui9R/20unoakDZZW1IVmgJiHTU8CY+ZpnvgJ3gi6Wn8RxfDqCqF5cVXec/h+NDXMWKhkZaf5PlYQdt19tM0TfLaN3CDTyHWt0ytTsZ3klEAnpBi/9chavPQkp+eHUjt+Blg0khPie+2J1B3Mmz5EEqvWNvV6Qa8Jifp3zYcmgpOsnXZsb4BaBP3sJ81/2kpZHIk8fX0sJuJQOZR7n2gjqbOJXsQn1McYiIXAUxQypU6kulIzdHBb7JCX79HfzMtGhq+v7WDj+1KdVvZ5fKYwS6Jdi7aPArmuCD6+rqS//F+Vf3A2WneoLPReFGDU32C9JT+4/d8+eyFpqTpg7zTd+7sWth4VcDyPg1xu4zERVqr0PU4Gf94/5z/HGaP6frNJZVpLbXaeS6FvejALiwo+tSPw01ysmlmNgAWBRbZh5RHjYpylURaRmsXPRMLB83Dxj1QWO/4K50H+ANmGjg8FXJhFOoQDUGDfyFzCUBmTpZrXFALQ2mgVmTLTbBVJxdCtbwe2V9nRmKbDUiYCr3tXQwZawEw3G+GcvZjwSsJCrsj0s1Hxpye+yIESRl8SEJth5ediXNo013iuGTkbIML+sQxj61rvJK34BO2Knu0OiADoayIpMulQk5FCZ0hhvP9gzzMIdO+vwL5JekbcrlMLMMU+4sXJ9ofwTB/hCBx78t3OS/bRp6+PAJ0ye3WRXQQZT6ys7yay7Gv1M4fXLqMRv/OIIoj3xXd6/h5S47npQQRZa0dKih+RuowpbOxgkCVZBLVDr4U2pLY+q6hYkv1zUG4QKz9KCDf/KWjrMWnwl/BAP+/KClhIjw102e/xUnLX4u6vFVTCpKCSAnQB75qlISBPk+7fjlcSBB4KqNcyMUsSpQxdTjNyXudMf2J1MGs2fR33Kr+nqGq9zau+Ov9I21uz+RsL3LlCmVakvWqT5NQ/sThD4EP4/0mD6jUPzERhMSqZpjIpzkSkkVaY+fO3pMXwI+lmWfaAVXPmWeCgTrViygiMKGlXYZ1xIeEpewdJGWGyq9yABq8HYnlehQPuRdtsnPDjJSipKE795YsR/9u8Aj/JzwJIrn5KG7PxrINTIQixq+O3KCTop/h98Ef7GHGOEI/0Xwb51/x9Ph365ffS6k3sgpgvtuBIcKeBcm+IeYACr+If+o6ZGchty7z6f4Bp7sCZjvVJIw7aLg9/jzJPMRSj3OfI6w9D7jHyKHH6Z5jK6QavAjNJwZrNRkAdMBSf+Tg9RBkdonISdy0tfsSDAImnmJPqtv32Xagi086LCJFisWnBFykJIoKBgkC65YKfGT4iYmRIEdQ81ffEablTy47KWQKXLGnhU2cEzXj+81qi5F2AgdaJZ32Gao4jIUPQJI6SPe+DfexERQk8cqcCTQCqX5JiZ4QMx+GP8wHPzGmpj40JroKBgG3OSaDt4+dHQ6ZvRxEuZA0rSV1DPyw4uLxkA32wK+a3KpQMnGSvh9lIs+QSmK4mGU4qnIoclW27N5G28iB6O/3Vhn+Ph2tFh8cJIAYtETPnsVPdvUOE+Gv5gQSjabGDhpIBwOPIvGJ4kgHkPxkwAi1r2uWEzqDLbwyR98PVvQjX0xiRomLAnNPkgws7W7EqdKl9SWtUhn/GELQZdw0Vd+Oxqx3ZIrgaWCnHHkYeteR3XRNbseh9iiWQ4o13NeURIr1ghk+gW3Z+CcwBIrc1EqoUqv6PjKMDR6lgsDUZy7NH644U0QLRhGNdHi6+awUFk8DEIvh9FQYYc4YwyXEOscL9Tqyxc3vHmmcZhuAo7GdDITTwU7fQv6r9/0HZbmG5xtpoIPC/po+S9zsWUJLij0CyNQqKHiu9wBle4CXhMN43H4uy8wMyzpOOpD2D8EcNPmEC4etpRVKs4/3w3x9+QM65EyyOt67pJ0UHLw4JdxEjD06BhriB8PtHYRdrgpPHRtI4wfFXwdIwx68M8BQvzoIOMW6e5MIxhxFe0U00aQIIsgLIxk9NkJl92TCkrLIX1SG54wrpMaVY3pc8C/4V1DlAiCIBEgnniwOwtbJKakTnkdwcUHlxARiQgRyOEhTxBwjcnnO9HB/w2mNEV7zBv710rdJtfpBwxGioyh7KKuw98a1GsjvcUL+uRz6Cc1L6/gR0loGgIDIawUDqDvQL8pH42p+2mnCKR5PYpFmmQ75a76hBM5xt5/MQ+plgtaoQRPOuwLbARdJM0hYAhiGEkiH2nEH/GA0p+Iuqj4/r3x48UotKXZqYbSIPRZYGKI0D1VYfRqHj8WMLVhUZw7CEUDWqHQdoAMIDXcYzv8So8PNzZqZJDFDQO7NNrc+JX/CtITDBy2/FpL7fF5hgp+HcgHOJaqT1YV9EcAUD8TM9t/nNAKT/fhipzoM02lXI7HXe/I2JQV2VtT8WmkcsyU73SDqgu+8Ns3LTNeoDSNz2MSCVhBfHWl9U3BWOlzziQR7sMZWOAW7wXkExvcq3vps82EpJYJfjTx7dUWPYBYY8j/Vc4IiOm7tQHTwVgATaOHb7sDpD7o8i8Y0NxzUBLGbGX99EGmmHKZrbqP8BPbiV/z2k126pJI3to75usHTw1toLVQvbrkn1AP/J2bnDh0xW8IJj0gf/qfIdLOwU3V4XPp3evi3/Rp6XuA3ec0EzI/MuhBGtRBznfEwPw+7QOqLovLkU6ufNSCg15SnyDitENaTJnixY2LAimdf52GwLfTEvaRbubffh/IcdTcRO/YwjTkWryj9QEdFmySLxD0XnAOEUjcWKBvqcJf7QogBNpKSP6Zr7BB3kt7+OFRzZ7RYTURNYYRDlBVAoeszEUAHyZviC4v4h0qd4U/DKnWUJezf18IVyFGTfVRDmwZrYBv34zw19JiR4MzsCAf+MvIsIYlzKVh663kyvCTXX9ARZP8vmUdSpPRQGnLQtavBWrn/+uc2r/HPOy/1eJTy9Vg/rZ0uxVGx8/ip1XyP8FjI0SZzDGcsVOHD8Ilds87T3cndRZoLHSqA/h9PN6tmCz4LfKFEhFLw5sk+J4Xf8ffK0VhP9fmwaR/NbpZwz0xLPDvdAK/SuWskWERPISCeu00rsKGvkf2SrXTBTbw70qC+5Q3yalvmrl80ptuts/rHtN8iv065DW8zGHPH9N2LPvQynTaaS8hTpvKSJ7p2eOm88TQ9IA536pLTlsK+vl/L925t+a6RxlQR4cziEQh13B50+M3OXXaoM55h2rU31yLvXHpl4yy/DyAvRiYtz90mM/CDUlbaXRA5cqP4B89xoyuh2VI+WUyHkLaWSRyjsfGRZzJt1zkExT8sSn/MnL8HoL+41b+BYH/cPvZR7VixYs4iHiZeqBAiZLtf9ObP4xseqMjlXjpdSQUFL2OGCKlN5VN+ff2QgqU/vWPy+HnbyPjcvjRkku8DFoyKvrBXhCRMlhKp/wH/2LCP6xPcezsfuBC9xpxm6/pmGQ17H6VY8TYYmpf5pKPqQpt2v+Q6xg7/dJFmRU9I7hF8xD/vtD+6Bfz9yr1CarGj3QPC6BJqaNHqqUidtvU3aiDs4TgGdo3O48BxvlajqgCD44T4SxDCvm5a8DLQf9ISmLkUVZNrjReHT/WAQ==";
}
