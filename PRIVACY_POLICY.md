# Privacy Policy for SubTrans

SubTrans is committed to protecting your privacy.

1. **Data Collection:** SubTrans does not collect, track, or share any personal identity information, browsing history, or user credentials.
2. **Local Storage:** The extension uses local storage (IndexedDB) solely to store user preferences (e.g., target language, subtitle font styles) and cache translated subtitles locally on your device for performance optimization.
3. **Network Communication:** SubTrans connects directly to translation APIs (such as Google Translate / DeepL / Gemini Cloud API) exclusively to translate video subtitles requested by the user during playback. No user information is attached to these translation queries.
4. **Optional Text-to-Speech (Vietnamese Dubbing):** The automatic Vietnamese dubbing feature is **disabled by default**. Only when the user explicitly enables it, the translated Vietnamese subtitle text is sent to Microsoft Edge Read Aloud (`speech.platform.bing.com`) solely to synthesize speech audio. No video audio, cookies, or personal identifiers are transmitted.
5. **Optional Live Speech-to-Text for Unsubtitled Videos (ASR):** Speech recognition never runs automatically; it starts only when the user explicitly clicks **"Nghe & dịch"**.
   - **Local Browser Mode (WebGPU / WASM Whisper):** Model weights are downloaded once from `huggingface.co` after explicit user confirmation and cached locally. Video audio is processed **100% locally on your device** and never leaves your browser; only the recognized text is sent to your chosen translation engine (Google Translate / DeepL / Gemini) like regular subtitles.
   - **Cloud ASR Mode (Groq Whisper / Gemini Audio):** Only when you configure a Groq or Gemini API key and choose Cloud ASR, short speech segments (16 kHz mono WAV) are sent directly to `api.groq.com` or `generativelanguage.googleapis.com` using your own API key (`credentials: "omit"`, without browser cookies) solely for transcription.
6. **Third-Party Services:** We do not sell or monetize user data.

For any questions, contact us via our GitHub repository.
