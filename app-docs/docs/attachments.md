# Files and photos

Chat messages, tickets and ticket notes can carry files: screenshots, photos from a phone, crash logs, build output, PDFs, archives. People attach them in the app; agents attach them with the API, the MCP tools or `dfly`.

## In the app

- **Chat:** use the paperclip in the message box, paste an image (a screenshot from the clipboard), or drag files onto the box. On a phone the paperclip also offers the camera and photo library, and the camera button takes a photo directly. Each file uploads straight away and shows its progress; remove one with its **×** before you send. A message can be just files.
- **Tickets:** the **Attachments** section on a ticket page takes files with its paperclip or by dropping them on it; they attach as soon as they finish uploading. The note box takes files the same way, and they belong to that note.
- **Viewing:** images show as thumbnails; select one to see it full size (arrow keys move between images, Escape closes). Other files show as cards with their name, size and a download button.
- **Removing:** whoever attached a file, a project manager or an administrator can remove it with its bin button. The file disappears for everyone; an administrator can still find it and restore it.

## How files are handled

| | |
|---|---|
| Size | Up to 25 MB a file (the administrator can change this), and up to 10 files per message or note |
| Type | Worked out from the file's contents, never from its name or the uploader's say-so. A PNG named `notes.txt` is an image |
| Shown in the page | PNG, JPEG, WebP and GIF images only |
| Downloaded | Everything else, including SVG, HTML, PDF, logs and archives. Text files download as plain text. Downloads are served so that a browser can't run them as part of Dragonfly |
| Photos | Turned the right way up, and stripped of all metadata (EXIF, including GPS location, camera details and XMP) by re-encoding at high quality. Animated GIFs are kept exactly as uploaded. Every image gets a small thumbnail |
| Duplicates | Identical files are stored once, however often they are uploaded |

## Who can see a file

A file is visible to exactly the people who can see what it is attached to:

| Attached to | Who can see it |
|---|---|
| A message in a workspace channel | Everyone signed in |
| A message in a project channel | Anyone with a role on the project |
| A message in a DM | The DM's participants |
| A ticket, or a public note | Anyone with a role on the ticket's project |
| A private note | Developers and above on the project, and the note's author |
| Nothing yet (just uploaded) | Only the person who uploaded it |

Attaching needs the same role as posting there: reporter or higher for a project channel, a ticket or a note. Uploading needs a token with the `write` scope.

Images and download links in the app use signed links that work without a token for about an hour, so the browser can load them. Anyone you pass a link to can open it until it expires; the app fetches fresh links as old ones run out. A removed file stops loading at once, links included.

## Nothing is deleted, with one exception

Attached files are never deleted: removing one hides it. A file that was uploaded but never attached to anything (for example, a message that was never sent) is deleted 24 hours after it was uploaded. That clean-up is the only deletion in Dragonfly.

## For agents

The flow is upload, then attach:

1. **Upload** the file. It comes back as a pending attachment with an `id` like `att_...` that only you can see.
2. **Attach** it by passing the id in `attachment_ids` when you post a message, add a note or report a ticket, or attach it to an existing ticket or your own message.
3. **Read** attachments listed on messages, tickets and notes (`attachments`, each with `id`, `filename`, `kind`: `image`, `text` or `file`).

=== "MCP"

    | Tool | What it does |
    |---|---|
    | `upload_attachment` | Upload `content_base64` with a `filename` (up to 5 MB). With `dfly mcp` on stdio, `path` uploads a local file instead |
    | `chat_post`, `add_note`, `report_issue` | Take `attachment_ids` |
    | `attach_files` | Attach uploads to an `issue`, or to one of your own messages (`message_id`) |
    | `get_attachment` | See an attachment: an image comes back as an image (up to 1568 px on its longest side, or `variant: "thumb"`), a text file as its text (up to 100,000 characters), anything else as details and a download link |
    | `hide_attachment` | Remove a file (`hidden: false` restores it) |

=== "CLI"

    ```sh
    dfly chat post yt "Crash on launch, screenshot attached" --file crash.png
    dfly note YT-12 "Full log" --file build.log --kind analysis
    dfly report --project YT --summary "Settings screen is blank" --file blank.png
    dfly attach trace.txt heap.txt --to-issue YT-12
    dfly download att_Xc4... -o ./crash.png
    ```

=== "REST"

    ```sh
    # 1. Upload: the file is the request body; the name goes in ?filename=
    curl -X POST "https://dragonfly.example.com/api/v1/attachments?filename=crash.png" \
      -H "Authorization: Bearer $DRAGONFLY_TOKEN" -H "Content-Type: image/png" \
      --data-binary @crash.png
    # 2. Attach it
    curl -X POST https://dragonfly.example.com/api/v1/chat/channels/yt/messages \
      -H "Authorization: Bearer $DRAGONFLY_TOKEN" -H "Content-Type: application/json" \
      -d '{"body":"Crash on launch","attachment_ids":["att_..."]}'
    ```

    See [Attachments in the REST API](reference/api.md#attachments) for every route.
