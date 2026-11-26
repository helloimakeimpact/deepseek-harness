/* Test executable for direct kernel denials and observable helper termination. */
#define main indus_browser_file_main
#include "../../native/indus-browser-files.c"
#undef main

static int hold(const char *path) {
    int marker = openat(ROOT_FD, path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    if (marker == -1) return file_error(errno);
    if (dprintf(marker, "%ld\n", (long)getpid()) < 0) return IO_FAILED;
    if (close(marker) != 0) return IO_FAILED;
    for (;;) pause();
}

int main(int argc, char **argv) {
    if (argc == 5 && strcmp(argv[3], "hold-read") == 0 && strcmp(argv[1], "read") == 0)
        return hold("read-pid");
    if (argc == 5 && strcmp(argv[3], "hold-create") == 0 && strcmp(argv[1], "create") == 0)
        return hold("hold-create");
    if (argc == 4 && strcmp(argv[1], "raw-read") == 0) {
        int fd = open(argv[3], O_RDONLY | O_NOFOLLOW);
        if (fd == -1) return file_error(errno);
        char bytes[64];
        ssize_t count = read(fd, bytes, sizeof(bytes));
        close(fd);
        return count >= 0 && write_all(STDOUT_FILENO, bytes, (size_t)count) ? OK : IO_FAILED;
    }
    if (argc == 4 && strcmp(argv[1], "raw-create") == 0) {
        int fd = open(argv[3], O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
        if (fd == -1) return file_error(errno);
        int result = write_all(fd, "probe", 5) ? OK : IO_FAILED;
        close(fd);
        return result;
    }
    return indus_browser_file_main(argc, argv);
}
