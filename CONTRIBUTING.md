# Development

Install the dependencies and build the native targets as described in [README](README.md). Run `npm test` after changes. The safety suite uses temporary homes. Set `FF_TEST_VOLUME` to a writable test directory on a second mounted volume to exercise cross-volume copy and undo. Only use a disposable volume.

## Optional embeddings

The engine expects a compatible quantized all-MiniLM-L6-v2 export. Obtain the two files from a distribution you trust, for example [Xenova/all-MiniLM-L6-v2](https://huggingface.co/Xenova/all-MiniLM-L6-v2). Check the model terms before use. Place them under `assets/models/all-MiniLM-L6-v2/` before packaging.

| File | SHA-256 of the tested local version |
| --- | --- |
| tokenizer.json | da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0 |
| onnx/model_quantized.onnx | afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1 |

Without these files the model test skips and the engine can still use rules. The tokenizer and model weights are excluded from source control. The npm package supplies ONNX Runtime. See [runtime notices](assets/licenses) and [Lucide icon credits](assets/licenses/lucide.txt).

Use fictional file names in new fixtures. Keep sensitive documents and generated app bundles out of pull requests.
