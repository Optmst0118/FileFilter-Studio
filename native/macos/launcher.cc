// Uses Electron's MIT-licensed main-process startup contract.
// The bundled renderer, GPU and sandbox helpers keep their own entry points.
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <sys/stat.h>
#include <unistd.h>

extern "C" int ElectronMain(int argc, char* argv[]);
extern "C" int ElectronInitializeICUandStartNode(int argc, char* argv[]);

namespace electron::fuses {
bool IsRunAsNodeEnabled();
}

static void restoreStream(int descriptor, FILE* stream, const char* mode) {
    struct stat status;
    if (fstat(descriptor, &status) == -1 && errno == EBADF)
        (void)freopen("/dev/null", mode, stream);
}

int main(int argc, char* argv[]) {
    restoreStream(STDIN_FILENO, stdin, "r");
    restoreStream(STDOUT_FILENO, stdout, "w");
    restoreStream(STDERR_FILENO, stderr, "w");

    const char* runAsNode = std::getenv("ELECTRON_RUN_AS_NODE");
    if (runAsNode && *runAsNode && electron::fuses::IsRunAsNodeEnabled())
        return ElectronInitializeICUandStartNode(argc, argv);

    return ElectronMain(argc, argv);
}
