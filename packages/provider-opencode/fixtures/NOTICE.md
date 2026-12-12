# Third-party notice

This notice covers OpenCode material throughout `@agen-ai/provider-opencode`, including the adapter,
scripted server, fixtures and test reference files. The fixtures include sanitized traffic from
OpenCode 2.2.5 (`opencode serve`), with OpenCode text such as tool descriptions and agent
documentation. OpenCode material is distributed under this license:

```
MIT License

Copyright (c) 2025 opencode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Source: <https://github.com/anomalyco/opencode/blob/dev/LICENSE>.

`v2.2.5/openapi.json` records the document OpenCode 2.2.5 serves at `GET /openapi.json`. The served
document differs from the OpenAPI document tracked in OpenCode's source repository. Its descriptions,
summaries and titles are OpenCode's and carry the same license.

`account-quota/opencode.json` describes the OpenCode Go usage response as read from OpenCode's own source at tag
`v1.18.18`; its source paths are listed in the file.
