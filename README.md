# specnext-lab

Herramientas para desarrollar y probar programas para el ZX Spectrum Next en un PC Windows
que no puede ejecutar programas nativos sin firma: todo corre como WebAssembly dentro de Node.js.

## JNext para Node con red (ESP-01)

[JNext](https://github.com/jorgegv/jnext) (GPLv3) ya tiene un target para Node (`jnext.js` +
`jnext.wasm`), pero rechaza `--esp` porque WebAssembly no tiene sockets. Este repo añade:

- `overlay/src/esp01/src/esp_socket_node.js`: un `worker_threads` de Node tiene los sockets reales
  (`net`, `dgram`, `dns`) y responde de forma síncrona al emulador (SharedArrayBuffer + `Atomics.wait`),
  porque el bucle headless de JNext nunca cede el control al bucle de eventos de Node.
- `overlay/src/esp01/src/esp_socket_node.cpp`: la interfaz `esp_socket_platform.h` sobre ese canal.
- `patches/jnext-node-esp.patch`: acepta `--esp` en la versión Node, ejecuta el ESP sin hilo propio
  (en línea, una vez por frame), SNTP por el mismo canal y `AT+PING` desactivado (Node no tiene ICMP).

El workflow [`build.yml`](.github/workflows/build.yml) descarga el código de JNext v1.5.0, aplica los
cambios, compila con el Emscripten fijado por JNext y publica `jnext-node.zip` como Release.

Uso:

```
node jnext.js --headless --esp --sdcard next.img --load programa.nex \
     --delayed-screenshot captura.png --delayed-screenshot-frames 500 \
     --delayed-automatic-exit-frames 520
```

Recuerda que JNext rechaza conexiones a 127.0.0.1: los servidores de prueba deben escuchar en una IP de red.

Licencia: GPLv3, como JNext.
