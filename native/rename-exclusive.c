// Atomic macOS rename. Report only errno; never print the supplied paths.
#include <errno.h>
#include <stdio.h>

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    if (renamex_np(argv[1], argv[2], RENAME_EXCL) == 0) return 0;
    fprintf(stdout, "%d\n", errno);
    return 1;
}
