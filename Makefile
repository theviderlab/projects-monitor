# Development shortcuts. The recipes only call npm, node, code and powershell, so they
# work the same with sh (Git Bash) or with cmd as make's shell.
# Usage: make <target>   (no target shows the help)

ARCH      := $(if $(filter ARM64,$(PROCESSOR_ARCHITECTURE) $(PROCESSOR_ARCHITEW6432)),arm64,x64)
VSIX      := out/projects-monitor-win32-$(ARCH).vsix
EXT_ID    := theviderlab.projects-monitor
PS        := powershell -NoProfile -ExecutionPolicy Bypass -File
LOG       := $(USERPROFILE)/.claude/projects-monitor/logs/reporter.log
PART      ?= patch
LINES     ?= 50

.DEFAULT_GOAL := help
.PHONY: help deps build watch typecheck check test test-unit test-reporter package release release-notes \
        install uninstall reinstall clean logs logs-follow dev-hooks dev-hooks-remove time-check clean-test clean-test-remove \
        demo demo-trigger demo-remove

help: ## Show this help
	@node -e "require('fs').readFileSync('Makefile','utf8').split(/\r?\n/).forEach(l=>{const m=l.match(/^([\w-]+):.*?## (.*)/);if(m)console.log('  '+m[1].padEnd(18)+m[2])})"

deps: ## Install the devDependencies (npm install)
	npm install

build: ## Compile TypeScript to out/
	npm run build

watch: ## Compile in watch mode
	npm run watch

typecheck: ## Check types without emitting files
	npx tsc -p . --noEmit

check: typecheck test ## Full check before committing (types + all tests)

test: test-unit test-reporter ## Run all tests (unit + reporter)

test-unit: ## Unit tests (node:test)
	npm test

test-reporter: ## PowerShell reporter tests (FILTER=text to filter)
	$(PS) scripts/test-reporter.ps1 $(if $(FILTER),-Filter "$(FILTER)")

package: ## Package the extension for Windows (out/projects-monitor-win32-{x64,arm64}.vsix)
	npm run package

release: build ## Release: version + CHANGELOG + commit + tag vX.Y.Z, no push (PART=patch|minor|major or VERSION=X.Y.Z; DRY=1 previews)
	node scripts/release.js $(or $(VERSION),$(PART)) $(if $(DRY),--dry-run)

release-notes: build ## Print a version's CHANGELOG section (VERSION=X.Y.Z)
	node scripts/release.js --notes $(VERSION)

install: package ## Package and install the .vsix for this machine's architecture in VS Code
	code --install-extension $(VSIX) --force

uninstall: ## Uninstall the extension from VS Code
	code --uninstall-extension $(EXT_ID)

reinstall: clean install ## Clean, rebuild and install from scratch

clean: ## Delete out/
	node -e "require('fs').rmSync('out',{recursive:true,force:true})"

logs: ## Show the last lines of the reporter log (LINES=50)
	@powershell -NoProfile -Command "if (Test-Path -LiteralPath '$(LOG)') { Get-Content -LiteralPath '$(LOG)' -Tail $(LINES) } else { Write-Output 'No log at $(LOG). Requires PROJECTS_MONITOR_DEBUG=1 (make dev-hooks enables it).' }"

logs-follow: ## Follow the reporter log live (blocks; Ctrl+C to exit)
	@powershell -NoProfile -Command "if (Test-Path -LiteralPath '$(LOG)') { Get-Content -LiteralPath '$(LOG)' -Tail $(LINES) -Wait } else { Write-Output 'No log at $(LOG). Requires PROJECTS_MONITOR_DEBUG=1 (make dev-hooks enables it).' }"

time-check: build ## Check time\ and show events, spans and hours (SINCE=2h|HH:mm|date, PROJECT=, FROM=, TO=, CSV=file)
	node scripts/time-check.js $(if $(SINCE),--since "$(SINCE)") $(if $(PROJECT),--project "$(PROJECT)") $(if $(FROM),--from "$(FROM)") $(if $(TO),--to "$(TO)") $(if $(CSV),--csv "$(CSV)")

dev-hooks: ## Install the development hooks in .claude/settings.local.json
	node scripts/install-dev-hooks.js

dev-hooks-remove: ## Remove the development hooks
	node scripts/install-dev-hooks.js --remove

clean-test: package ## Open an isolated VS Code with a fake clean profile (%TEMP%\projects-monitor-clean-test) and the .vsix installed
	node scripts/clean-test.js

clean-test-remove: ## Close the isolated VS Code and delete its fake profile, data and extensions
	node scripts/clean-test.js --remove

demo: package ## Open an isolated VS Code with demo data for the README captures (SCENARIO=overview|quick-pick, SIZE=1280x800)
	node scripts/demo-scenario.js $(if $(SCENARIO),$(SCENARIO)) $(if $(SIZE),--size $(SIZE))

demo-trigger: ## Alert the demo permission again: notification, or toast if no window has focus (DELAY=seconds)
	node scripts/demo-scenario.js trigger $(if $(DELAY),--delay $(DELAY))

demo-remove: ## Close the demo VS Code and delete its data (%PUBLIC%\projects-monitor-demo)
	node scripts/demo-scenario.js --remove
