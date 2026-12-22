# Development Guide — ABAPKIT AI (VS Code)

## Build & Test

```bash
cd abapkit-vscode
npm install
npm run build
npm test
```

## Package `.vsix`

```bash
npm run build
npx @vscode/vsce package --skip-license --allow-missing-repository
```

## Run in Extension Development Host

1. Open `abapkit-vscode` in VS Code.
2. Press **`F5`** to launch the Extension Development Host.
