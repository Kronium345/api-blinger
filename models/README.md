# Models

| File                                                | What                                               | Source                                                         | Licence                                            | SHA-256                                                            |
| --------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------ |
| `face_detection_yunet_2023mar.onnx` (232,589 bytes) | YuNet face detector, input 1×3×640×640 float32 BGR | OpenCV Zoo, https://huggingface.co/opencv/face_detection_yunet | MIT, copyright (c) 2020 Shiqi Yu (`LICENSE-yunet`) | `8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4` |

Used only to count faces for the main photo rule (plan 12, `docs/decisions.md`). Replacing the file means re-running `npm run faces:eval` and updating this table.
