---
kind: api
schemaVersion: 1
description:
  Google Drive v3 file reads — metadata JSON and binary content downloads.
domains:
  - drive.google.com
shortName: Google Drive
icon: 📁
apiHost: https://www.googleapis.com
auth:
  # authorization_code: file reads with a user's Drive scope. The
  # authorizeParams pair is the mint-time refresh-token precondition —
  # Google issues no refresh token unless the consent asked for one
  # (access_type=offline), and prompt=consent forces the consent screen
  # on re-mints. The download ops stream to `saveTo`; the store domain is
  # drive.google.com (domains[0]), not the apiHost host.
  kind: oauth2
  grant: authorization_code
  tokenUrl: https://oauth2.googleapis.com/token
  authorizeUrl: https://accounts.google.com/o/oauth2/v2/auth
  clientId:
    secret: gdrive_client_id
  clientSecret:
    secret: gdrive_client_secret
  tokenEndpointAuthMethod: client_secret_post
  scopes:
    - "https://www.googleapis.com/auth/drive.readonly"
  authorizeParams:
    access_type: offline
    prompt: consent
responseShape:
  format: json
  charset: utf-8
operations:
  # Download ops omit `accept`: the parser substitutes "*/*" for a
  # download op with no authored accept (application/json on a binary
  # endpoint can 406). The download arm skips parse/errorPath/transform
  # by declaration; the body streams to the caller's `saveTo` path.
  - name: filesDownload
    via: restGet
    path: /drive/v3/files/{fileId}
    download: true
    params:
      fileId:
        description: The ID of the file to download.
      alt:
        description: Content form — `media` returns the file content.
        default: "media"
      acknowledgeAbuse:
        description: Set true to allow downloading files flagged as abusive.
  - name: filesExport
    via: restGet
    path: /drive/v3/files/{fileId}/export
    download: true
    params:
      fileId:
        description: The ID of the Google Workspace file to export.
      mimeType:
        description: The MIME type to export the file as (e.g. application/pdf).
        required: true
  # Sibling text op — same guide, same auth, plain inline JSON: proves
  # the download flag is per-op, not per-guide.
  - name: filesMetadata
    via: restGet
    path: /drive/v3/files/{fileId}
    accept: json
    params:
      fileId:
        description: The ID of the file whose metadata to read.
      fields:
        description:
          Comma-separated metadata fields to return (partial response).
---

# Google Drive v3 downloads (synthetic axis guide) — download axis

Compressed twin of the real Google Drive v3 API shape — the only provider whose
byte-download behavior is probe-verified end-to-end (plain authenticated GETs
serve `200` + full `Content-Length` at multi-GB sizes, so the plain streaming
download arm covers the full range; no chunked op is declared). Covers the
`download` axis the way `dnb` carries the error envelope: `download: true` on
`restGet` ops, the omitted-`accept` → `*/*` parser substitution, and the
production combination no other fixture carries (`oauth2 authorization_code` +
`authorizeParams` + `download: true`). No live endpoint — exercised only against
mocked transport. Doubles as the authoring template for the caritas
`google-drive-v3` port.

## Operations

- **`filesDownload`** (`restGet`, `download: true`) — `/drive/v3/files/{fileId}`
  with `alt=media` (defaulted): the file's binary content, streamed to `saveTo`.
- **`filesExport`** (`restGet`, `download: true`) —
  `/drive/v3/files/{fileId}/export?mimeType=…`: a Google Workspace file exported
  to the requested MIME type, streamed to `saveTo`.
- **`filesMetadata`** (`restGet`, inline JSON) — `/drive/v3/files/{fileId}`
  without `alt=media`: the file's metadata document — the sibling text op on the
  same guide.
