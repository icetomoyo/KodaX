# Issue 452: image token estimates and the compaction notice

Fixed after `v0.7.97-rc.5`, unreleased. Unit tests cover the formula, the
GLM cap, unknown sizes and a model switch. Run these steps with a real model
before release.

## Contract

- An image with a known sent size costs `ceil(min(width × height, cap) / 750)`
  tokens.
- `cap` is 6 100 000 pixels for every GLM model and 1 150 000 otherwise. A
  custom provider model can set `imagePixelCap`.
- An image whose size is unknown still costs 1500 tokens.
- The notice reads "Context auto-compacted (was ~Xk tokens, now ~Yk)".

## Setup

- A KodaX build that contains the fix.
- A GLM model through `zhipu-coding`, for example `glm-5.3-flash`.
- Three PNG files: 512×512, 1920×1080 and 3840×2160.

## Cases

### 1. GLM estimate follows the image size

1. Start a new session and attach the 3840×2160 image with a short question.
2. Expected: the context display rises by about 8100 tokens, not 1500. The
   provider reports about 8000 input tokens for the image.
3. Attach the 512×512 image in a new session.
4. Expected: the display rises by about 350 tokens.

### 2. Other models keep the smaller cap

1. Switch to an Anthropic or OpenAI model and attach the 3840×2160 image.
2. Expected: the display rises by about 1530 tokens.

### 3. Switching models re-prices old images

1. In one session, attach the 3840×2160 image on a non-GLM model.
2. Switch to a GLM model and send a text message.
3. Expected: the context display rises by about 6600 tokens for the old image
   on the next turn.

### 4. Compaction notice

1. Fill a GLM session with screenshots until auto-compaction runs.
2. Expected: compaction starts near the threshold, not about 20k tokens past
   it, and the notice shows both sizes, for example "Context auto-compacted
   (was ~400k tokens, now ~120k)".
3. Check the same notice in the REPL and in KodaX Space.

### 5. Visual tools

1. On a GLM model, run `visual_inspect` with several regions of a large
   screenshot.
2. Expected: the views come back, or the tool itself declines them for
   budget. The provider never rejects the request for size.
