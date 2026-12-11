/* specnext-lab: replaces appmake's ti8xk.c in the WebAssembly build. The TI-83/84
 * flash-app signer needs GMP, which Emscripten does not provide; the Spectrum
 * Next does not need it. */
#include "appmake.h"

option_t ti8xk_options[] = {
    {  0,  NULL,       NULL,                                OPT_NONE,  NULL }
};

int ti8xk_exec(char *target)
{
    (void)target;
    fprintf(stderr, "appmake: .8xk output is not available in the WebAssembly build\n");
    return -1;
}
