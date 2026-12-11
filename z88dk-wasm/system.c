/* specnext-lab: system() for z88dk's zcc built with Emscripten for Node.
 * Linked before libc, so this definition replaces Emscripten's (which cannot
 * run programs). The command line is handed to globalThis.__z88dkSystem
 * (prejs.js), which runs each z88dk tool as `node <tool>.js`. */
#include <emscripten.h>
#include <stddef.h>

EM_JS(int, z88dk_wasm_system, (const char *cmd), {
    var end = cmd;
    while (HEAPU8[end]) end++;
    var text = new TextDecoder().decode(HEAPU8.slice(cmd, end));
    return globalThis.__z88dkSystem(text);
});

int system(const char *cmd)
{
    int status;
    if (cmd == NULL)
        return 1; /* a command processor is available */
    status = z88dk_wasm_system(cmd);
    /* system() returns a wait status: exit code in bits 8..15 */
    return (status & 0xff) << 8;
}
