// Synthetic process-group fixture. All inputs come from runner.test.ts.
#define _POSIX_C_SOURCE 200809L
#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#define SHA256 CC_SHA256
#else
#include <openssl/sha.h>
#endif

#define CHECK(x) do { if (!(x)) exit(2); } while (0)

static int request(const char *base, int chat, int stream) {
    unsigned port;
    char path[128];
    CHECK(sscanf(base, "http://127.0.0.1:%u/%127s", &port, path) == 2 && port > 0 && port <= 65535);
    struct sockaddr_in target = { .sin_family = AF_INET, .sin_port = htons(port) };
    CHECK(inet_pton(AF_INET, "127.0.0.1", &target.sin_addr) == 1);
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    CHECK(fd >= 0 && !connect(fd, (struct sockaddr *)&target, sizeof(target)));
    const char *body = stream ? "{\"model\":\"fixture\",\"stream\":true}" : "{\"model\":\"fixture\"}";
    CHECK(dprintf(fd, "POST /%s/%s HTTP/1.1\r\nHost: 127.0.0.1:%u\r\nConnection: close\r\n"
                      "Content-Type: application/json\r\nContent-Length: %zu\r\n\r\n%s",
                  path, chat ? "chat/completions" : "responses", port, strlen(body), body) > 0);
    return fd;
}

static int receive(int fd, int stream, int probe) {
    char buf[4096];
    size_t n = 0;
    for (;;) {
        CHECK(n < sizeof(buf) - 1);
        ssize_t got = read(fd, buf + n, sizeof(buf) - n - 1);
        CHECK(got >= 0);
        if (!got) break;
        n += got;
        buf[n] = 0;
        const char *body = strstr(buf, "\r\n\r\n");
        const char *length = strstr(buf, "\r\nContent-Length: ");
        if (body && length && n == (size_t)(body + 4 - buf) + strtoul(length + 18, NULL, 10)) break;
        if (body && strstr(body, "\r\n0\r\n\r\n")) break;
    }
    close(fd);
    buf[n] = 0;
    // Probe adapters claim success even on bad streams so only relay checks can block credit.
    if (probe) return strstr(buf, "invalid-user") != NULL;
    CHECK(!strncmp(buf, "HTTP/1.1 200 ", 13) && strstr(buf, "usage") && (!stream || strstr(buf, "[DONE]")));
    return 0;
}

static void save(const char *name, const char *text) {
    FILE *f = fopen(name, "w");
    CHECK(f && fputs(text, f) >= 0 && !fclose(f));
}

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "zombie")) {
        pid_t pid = fork();
        CHECK(pid >= 0);
        if (!pid) _exit(setsid() < 0 ? 1 : 0);
        siginfo_t info;
        CHECK(waitid(P_PID, pid, &info, WEXITED | WNOWAIT) == 0 && !info.si_status);
        printf("%d\n", pid);
        fflush(stdout);
        getchar();
        return waitpid(pid, NULL, 0) == pid ? 0 : 1;
    }
    CHECK(argc == 5 && getpid() == getpgrp() && !getenv("C02_MOCK_UPSTREAM"));
    CHECK(!strcmp(argv[3], "harbor") || !strcmp(argv[3], "prime_envs"));
    CHECK(!strncmp(argv[4], "pilot-", 6) || !strncmp(argv[4], "held_out-", 9));
    int prime = !strcmp(argv[1], "prime"), high = !strcmp(argv[1], "prime_high");
    int on = !strcmp(argv[1], "on");
    int chat = !strcmp(argv[1], "chat"), probe = chat || !strcmp(argv[1], "responses");
    int root = request(getenv("OPENAI_BASE_URL"), prime || high || chat, high || probe);
    int invalid_user = receive(root, high || probe, probe);
    if (on) {
        int left = request(getenv("CODEDIVE_CHILD_BASE_URL"), 0, 1);
        int right = request(getenv("CODEDIVE_CHILD_BASE_URL"), 0, 1);
        receive(left, 1, 0);
        receive(right, 1, 0);
    }

    struct timeval now;
    struct tm utc;
    char time[32], step[192], doc[2048], result[160], hex[65];
    CHECK(!gettimeofday(&now, NULL) && gmtime_r(&now.tv_sec, &utc));
    CHECK(strftime(time, sizeof time, "%Y-%m-%dT%H:%M:%S", &utc));
    snprintf(step, sizeof step, "\"step_id\":1,\"source\":\"agent\",\"message\":\"mock\","
             "\"timestamp\":\"%s.%03ldZ\"", time, (long)now.tv_usec / 1000);
    const char *header = "\"schema_version\":\"ATIF-v1.8\",\"agent\":{\"name\":\"fixture\",\"version\":\"1\"}";
    const char *fork = ",\"tool_calls\":[{\"tool_call_id\":\"fork\",\"function_name\":\"delegate\",\"arguments\":{}}],"
        "\"observation\":{\"results\":[{\"source_call_id\":\"fork\",\"subagent_trajectory_ref\":["
        "{\"trajectory_id\":\"left\"},{\"trajectory_id\":\"right\"}]}]}";
    char children[1024] = "";
    if (on) snprintf(children, sizeof children, ",\"subagent_trajectories\":["
        "{%s,\"trajectory_id\":\"left\",\"steps\":[{%s}]},{%s,\"trajectory_id\":\"right\",\"steps\":[{%s}]}]",
        header, step, header, step);
    char user[192] = "";
    if (invalid_user) snprintf(user, sizeof user, ",{\"step_id\":2,\"source\":\"user\",\"message\":\"mock\","
        "\"timestamp\":\"%s.%03ldZ\",\"metrics\":{\"prompt_tokens\":1}}", time, (long)now.tv_usec / 1000);
    int len = snprintf(doc, sizeof doc, "{%s,\"session_id\":\"%s\",\"trajectory_id\":\"root\",\"steps\":[{%s%s}%s]%s}",
                       header, getenv("CODEDIVE_ATTEMPT_ID"), step, on ? fork : "", user, children);
    CHECK(len > 0 && (size_t)len < sizeof doc);
    unsigned char digest[32];
    CHECK(SHA256((const unsigned char *)doc, len, digest));
    for (int i = 0; i < 32; i++) snprintf(hex + 2*i, 3, "%02x", digest[i]);
    snprintf(result, sizeof result, "{\"outcome\":\"%s\",\"trajectorySha256\":\"%s\"}",
             prime && !strcmp(argv[2], "0") ? "fail" : "pass", hex);
    save("trajectory.json", doc);
    save("result.json", result);
    return !strcmp(argv[1], "error");
}
