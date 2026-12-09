# Third-party notices

Parts of this software are adapted from the projects below. Their license notices are reproduced as required.

## Pronto

Used in: `apps/api/src/modules/mail/templates.ts` (email layout), `packages/domain/src/calendar-links.ts` (Add to Google Calendar link, from `lib/gcal.ts`), `packages/channels/src/telegram.ts` and `packages/channels/src/viber.ts` (Telegram and Viber bot calls and webhook checks, from `lib/telegram.ts` and `lib/viber.ts`), `packages/domain/src/inventory-io.ts` and `apps/api/src/modules/inventory/inventory-io.service.ts` (inventory import column keywords, duplicate rules and export columns, from `components/inventory/import-inventory-modal.tsx` and `app/api/inventory/import|export`), `packages/domain/src/message-templates.ts` (the English texts of the booking confirmation, reminder, thank-you, re-activation and birthday messages, from `lib/email.ts` and `lib/telegram.ts`), `apps/api/src/modules/public/public.service.ts` (public booking page data, from `app/book/[slug]/page.tsx`), `apps/booking/src/pages/Book.tsx` (booking steps, from `app/book/[slug]/booking-form.tsx`), `apps/web/src/lib/offline-db.ts` (the offline till's IndexedDB store, from `lib/offline-db.ts`).

```
MIT License

Copyright (c) 2026 Pronto Contributors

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

## Noto Sans and Noto Sans Devanagari (fonts)

Used in: receipt PDFs (`apps/api/src/modules/sales/receipt-pdf.worker.mjs`), loaded unchanged from the
`@fontsource/noto-sans` and `@fontsource/noto-sans-devanagari` packages. Copyright 2022 The Noto Project Authors
(https://github.com/notofonts/latin-greek-cyrillic, https://github.com/notofonts/devanagari). Licensed under the
SIL Open Font License, Version 1.1 (https://openfontlicense.org); the full license ships in each package's `LICENSE` file.
The fonts are embedded (subset) in the PDFs, which the license allows; they are not sold on their own.

## web-push (library)

Used in: sending browser push notifications (`apps/worker/src/push/`), as the unmodified npm package `web-push` 3.6.7
(https://github.com/web-push-libs/web-push). Licensed under the Mozilla Public License 2.0 (https://mozilla.org/MPL/2.0/);
the full license ships in the package's `LICENSE` file. MPL-2.0 applies file by file: we use the package as a dependency and
don't change or copy its files, so our own code keeps its own licence. If its files are ever changed, those changed files must
stay under MPL-2.0 and their source be made available.

## unpdf (library), with PDF.js inside it

Used in: reading the text of PDFs a salon uploads to its AI knowledge base
(`apps/api/src/modules/knowledge/upload-text.worker.mjs`), as the unmodified npm package `unpdf` 2.2.3
(https://github.com/unjs/unpdf), MIT License, Copyright (c) 2023-present Johann Schopplich. It bundles Mozilla's PDF.js
(https://github.com/mozilla/pdf.js), Apache License 2.0, Copyright Mozilla Foundation, with its image decoders (PDFium's
JBIG2 decoder, BSD-3-Clause; OpenJPEG, BSD-2-Clause). The full licenses ship in the package's `LICENSE` and
`dist/licenses/` files. Only text is read; nothing of it is changed.
