/* Private macOS Seatbelt payload. FD 3 is the selected directory. */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#define ROOT_FD 3
#define FILE_LIMIT (16 * 1024 * 1024)

enum outcome {
    OK = 0,
    INVALID = 2,
    DENIED = 3,
    TOO_LARGE = 4,
    IO_FAILED = 5,
    UNKNOWN_WRITE = 6,
    CONFINEMENT_FAILED = 7,
    ALREADY_EXISTS = 8,
};

static int file_error(int error) {
    switch (error) {
        case EPERM:
        case EACCES:
        case ELOOP:
        case ENOTDIR:
            return DENIED;
        case EEXIST:
            return ALREADY_EXISTS;
        default:
            return IO_FAILED;
    }
}

static bool selected_root(const char *expected) {
    struct stat root;
    char actual[PATH_MAX];
    return fstat(ROOT_FD, &root) == 0 && S_ISDIR(root.st_mode)
        && fcntl(ROOT_FD, F_GETPATH, actual) == 0 && strcmp(actual, expected) == 0;
}

static bool permitted_environment(void) {
    extern char **environ;
    const char *names[] = {"HOME=", "LANG=", "LC_ALL=", "PATH=", "TMPDIR=", "__CF_USER_TEXT_ENCODING="};
    for (char **entry = environ; *entry != NULL; entry++) {
        bool found = false;
        for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
            if (strncmp(*entry, names[i], strlen(names[i])) == 0) {
                found = true;
                break;
            }
        }
        if (!found) return false;
    }
    return true;
}

static int qualify(void) {
    if (!permitted_environment()) return CONFINEMENT_FAILED;
    pid_t child = fork();
    if (child == 0) _exit(0);
    if (child > 0) {
        while (waitpid(child, NULL, 0) == -1 && errno == EINTR) {}
        return CONFINEMENT_FAILED;
    }
    if (errno != EPERM) return CONFINEMENT_FAILED;

    int sock = socket(AF_INET, SOCK_STREAM, 0);
    if (sock == -1) return errno == EPERM ? OK : CONFINEMENT_FAILED;
    struct sockaddr_in loopback = {
        .sin_family = AF_INET,
        .sin_port = htons(9),
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK),
    };
    int connected = connect(sock, (struct sockaddr *)&loopback, sizeof(loopback));
    int error = errno;
    close(sock);
    return connected == -1 && error == EPERM ? OK : CONFINEMENT_FAILED;
}

static bool valid_path(const char *path) {
    if (strlen(path) >= PATH_MAX) return false;
    for (const char *part = path; ; ) {
        const char *end = strchr(part, '/');
        size_t length = end == NULL ? strlen(part) : (size_t)(end - part);
        if (length == 0 || (length == 1 && part[0] == '.')
            || (length == 2 && part[0] == '.' && part[1] == '.')) return false;
        if (end == NULL) return true;
        part = end + 1;
    }
}

/* Each directory descriptor pins that component across renames. */
static int open_relative(char *path, int flags) {
    int parent = ROOT_FD;
    char *part = path;
    for (char *end = strchr(part, '/'); end != NULL; end = strchr(part, '/')) {
        *end = '\0';
        int next = openat(parent, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        int error = errno;
        if (parent != ROOT_FD) close(parent);
        if (next == -1) {
            errno = error;
            return -1;
        }
        parent = next;
        part = end + 1;
    }
    int fd = openat(parent, part, flags | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0600);
    int error = errno;
    if (parent != ROOT_FD) close(parent);
    errno = error;
    return fd;
}

static int read_bounded(int fd, char *buffer, size_t capacity, size_t *count) {
    *count = 0;
    while (*count < capacity) {
        ssize_t size = read(fd, buffer + *count, capacity - *count);
        if (size == 0) return OK;
        if (size < 0) {
            if (errno == EINTR) continue;
            return file_error(errno);
        }
        *count += (size_t)size;
    }
    return TOO_LARGE;
}

static bool write_all(int fd, const char *buffer, size_t count) {
    size_t offset = 0;
    while (offset < count) {
        ssize_t size = write(fd, buffer + offset, count - offset);
        if (size < 0 && errno == EINTR) continue;
        if (size <= 0) return false;
        offset += (size_t)size;
    }
    return true;
}

static int read_file(char *path, char *buffer, size_t capacity) {
    int fd = open_relative(path, O_RDONLY);
    if (fd == -1) return file_error(errno);
    struct stat info;
    size_t count;
    int result = IO_FAILED;
    if (fstat(fd, &info) == 0) {
        if (!S_ISREG(info.st_mode) || info.st_nlink != 1) result = DENIED;
        else result = read_bounded(fd, buffer, capacity, &count);
    }
    close(fd);
    if (result == OK && !write_all(STDOUT_FILENO, buffer, count)) return IO_FAILED;
    return result;
}

static int create_file(char *path, char *buffer, size_t capacity) {
    size_t count;
    int result = read_bounded(STDIN_FILENO, buffer, capacity, &count);
    if (result != OK) return result;
    int fd = open_relative(path, O_WRONLY | O_CREAT | O_EXCL);
    if (fd == -1) return file_error(errno);
    bool written = write_all(fd, buffer, count);
    int closed = close(fd);
    return written && closed == 0 ? OK : UNKNOWN_WRITE;
}

int main(int argc, char **argv) {
    if (argc < 3) return INVALID;
    if (!selected_root(argv[2])) return CONFINEMENT_FAILED;
    if (argc == 3 && strcmp(argv[1], "qualify") == 0) return qualify();
    if (argc != 5 || !valid_path(argv[3])) return INVALID;
    bool reading = strcmp(argv[1], "read") == 0;
    if (!reading && strcmp(argv[1], "create") != 0) return INVALID;
    char *end;
    long limit = strtol(argv[4], &end, 10);
    if (end == argv[4] || *end != '\0' || limit <= 0 || limit > FILE_LIMIT) return INVALID;
    size_t capacity = (size_t)limit + 1;
    char *buffer = malloc(capacity);
    if (buffer == NULL) return IO_FAILED;
    int result = reading ? read_file(argv[3], buffer, capacity) : create_file(argv[3], buffer, capacity);
    free(buffer);
    return result;
}
