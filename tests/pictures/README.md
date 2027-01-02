# Pictures of the Electron page

Each screen of the new window is compared with a picture of today's page. The pictures are made from the made-up library
in `library/` and are not in Git.

    node tests/pictures/take.js --out logs/pictures-old-app

A full run takes a few minutes and shows no window. `--only <part of a name>` takes just those screens.

To find a picture, do not open them one by one:

1. Read `CATALOG.md` in the output folder: one line for each screen, by area, with its sizes. `catalog.json` is the same as data.
2. To find a screen by a word on it: `grep -il "word" logs/pictures-old-app/text/*`.
3. Open `<screen>--<dark|light>--<wide|narrow>.png`. For people, `index.html` shows all of them.

`library-row-menu` and `record-row-menu` are taken as on a touch screen, the only place with that menu. With a mouse a row
shows its actions instead: `*-row-actions`.

Limits: the pictures use the answers of a Linux computer. Native message boxes, the loading screen of the start (the
lists have no loading state of their own), the
move from CUDA 12 to 13 and the Windows high-contrast themes are not in them. Only `record-ready`, `library-transcript`,
`chat-answer` and `settings-general` are also taken with increased contrast and at more sizes.
