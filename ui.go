package gormstudio

import "embed"

//go:embed ui/index.html ui/styles.css ui/app.js
var uiFS embed.FS
