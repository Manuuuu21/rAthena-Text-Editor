/* Detect and apply per-file tab width and soft-tab settings matching Sublime Text. */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    root.EditorIndentation = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';

    const MAX_SCAN_LINES = 1000;
    const MAX_INDENTED_SAMPLES = 200;
    const CANDIDATE_WIDTHS = [2, 3, 4, 8];

    const CODE_OR_CONF_EXT = /\.(?:conf|cpp|c|hpp|h|cc|cxx|c\+\+|h\+\+|inl|inc|lua)$/i;
    const YAML_EXT = /\.ya?ml$/i;

    // Matches rAthena NPC/function/monster/warp/shop/mapflag header declarations
    // (including space-separated headers so the user can still press Tab to fix them).
    const RATHENA_DECLARATION = new RegExp(
        '(?:^|\\r?\\n)[ \\t]*(?:'
        + 'function[ \\t]+script[ \\t]+[A-Za-z_]\\w*'
        + '|[A-Za-z0-9_@-]+[ \\t]+mapflag[ \\t]+[A-Za-z_]\\w*'
        + '|[A-Za-z0-9_@-]+(?:[ \\t]*,[ \\t]*\\d+){0,4}[ \\t]+(?:monster|boss_monster)[ \\t]+'
        + '|(?:-|[A-Za-z0-9_@-]+(?:[ \\t]*,[ \\t]*\\d+){2,4})[ \\t]+'
        + '(?:(?:script|warp2?)(?:\\((?:CLOAKED|HIDDEN|DISABLED)\\))?|shop|cashshop|itemshop|pointshop|marketshop|duplicate\\([^\\r\\n)]*\\))[ \\t]+'
        + ')'
    );

    function isYamlFile(fileName) {
        return typeof fileName === 'string' && YAML_EXT.test(fileName.trim());
    }

    function isCodeOrConfFile(fileName) {
        return typeof fileName === 'string' && CODE_OR_CONF_EXT.test(fileName.trim());
    }

    function isRathenaScriptFile(fileName) {
        return !isYamlFile(fileName) && !isCodeOrConfFile(fileName);
    }

    function defaultIndentation(fileName) {
        if (isYamlFile(fileName)) {
            return { useSoftTabs: true, tabSize: 2 };
        }
        return { useSoftTabs: false, tabSize: 4 };
    }

    function looksLikeRathenaScript(sampleText) {
        if (!sampleText) return false;
        // Strip quoted strings and comments from the sampled prefix before testing declarations.
        const stripped = sampleText.replace(
            /"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
            match => match.replace(/[^\r\n]/g, ' ')
        );
        return RATHENA_DECLARATION.test(stripped);
    }

    function isColumnZeroCommentOrDirective(line) {
        return line.startsWith('#') || line.startsWith('//') || line.startsWith('/*');
    }

    function pickSpaceTabSize(incDeltas, spaceIndents, spaceIndentedLines, fallbackSize, isYaml) {
        let bestWidth = 0;
        let bestCount = 0;

        for (const width of CANDIDATE_WIDTHS) {
            const count = incDeltas[width] || 0;
            if (count > bestCount || (count === bestCount && count > 0 && width === fallbackSize)) {
                bestCount = count;
                bestWidth = width;
            }
        }

        if (bestCount > 0) {
            // In 2-space files (especially YAML with nested blocks or comments), occasional +4 jumps
            // can appear, whereas true 4-space files rarely have odd-multiple-of-2 lines (2, 6, 10...).
            if (bestWidth === 4) {
                const twoDeltas = incDeltas[2] || 0;
                const oddTwoLines = spaceIndents.oddTwoCount;
                if (twoDeltas > 0 && (twoDeltas * 4 >= bestCount || oddTwoLines * 5 >= spaceIndentedLines)) {
                    return 2;
                }
                if (oddTwoLines > 0 && oddTwoLines * 5 >= spaceIndentedLines) {
                    return 2;
                }
            }
            // Similarly, if +8 won only from multi-level jumps while +4 or +2 lines exist.
            if (bestWidth === 8) {
                if ((incDeltas[2] || 0) > 0 || spaceIndents.oddTwoCount * 5 >= spaceIndentedLines) return 2;
                if ((incDeltas[4] || 0) > 0 || spaceIndents.oddFourCount * 5 >= spaceIndentedLines) return 4;
            }
            return bestWidth;
        }

        // No positive increase deltas (e.g. a pasted snippet where every line shares one indent).
        if (spaceIndentedLines > 0) {
            if (isYaml && spaceIndents.min % 2 === 0) {
                return 2;
            }
            if (spaceIndents.oddTwoCount > 0) return 2;
            if (spaceIndents.oddFourCount > 0) return 4;
            if (spaceIndents.min === 3) return 3;
            if (spaceIndents.min >= 2 && spaceIndents.min <= 8 && CANDIDATE_WIDTHS.includes(spaceIndents.min)) {
                return spaceIndents.min;
            }
        }

        return fallbackSize;
    }

    function detectIndentation(text, fileName) {
        const defaults = defaultIndentation(fileName);
        if (typeof text !== 'string' || text.length === 0) {
            return defaults;
        }

        const yaml = isYamlFile(fileName);
        const rathenaScript = isRathenaScriptFile(fileName);

        let tabIndentedLines = 0;
        let spaceIndentedLines = 0;
        let hasAnyTab = false;
        let prevSpaces = null;

        const incDeltas = Object.create(null);
        const spaceIndents = {
            min: Infinity,
            oddTwoCount: 0,   // indent % 4 === 2 (2, 6, 10, ...)
            oddFourCount: 0   // indent % 8 === 4 (4, 12, 20, ...)
        };

        let lineCount = 0;
        let pos = 0;
        let sampleEnd = 0;
        const len = text.length;

        while (pos < len && lineCount < MAX_SCAN_LINES) {
            let nl = text.indexOf('\n', pos);
            if (nl === -1) nl = len;
            let end = nl;
            if (end > pos && text.charCodeAt(end - 1) === 13) end--;

            const line = text.slice(pos, end);
            pos = nl + 1;
            sampleEnd = pos;
            lineCount++;

            if (!hasAnyTab && line.indexOf('\t') !== -1) {
                hasAnyTab = true;
            }

            // Skip blank / whitespace-only lines.
            let firstNonWs = 0;
            while (firstNonWs < line.length && (line.charCodeAt(firstNonWs) === 32 || line.charCodeAt(firstNonWs) === 9)) {
                firstNonWs++;
            }
            if (firstNonWs === line.length) continue;

            if (firstNonWs === 0) {
                // Column-0 comments/directives shouldn't create artificial indent jumps into adjacent blocks.
                if (!isColumnZeroCommentOrDirective(line)) {
                    prevSpaces = 0;
                }
                continue;
            }

            const firstChar = line.charCodeAt(0);
            if (firstChar === 9) {
                tabIndentedLines++;
                prevSpaces = null;
                if (tabIndentedLines + spaceIndentedLines >= MAX_INDENTED_SAMPLES) break;
                continue;
            }

            // Leading starts with space: verify pure-space prefix (no mixed tab in leading whitespace).
            let hasLeadingTab = false;
            for (let i = 0; i < firstNonWs; i++) {
                if (line.charCodeAt(i) === 9) {
                    hasLeadingTab = true;
                    break;
                }
            }
            if (hasLeadingTab) {
                tabIndentedLines++;
                prevSpaces = null;
                continue;
            }

            // Ignore C-style block-comment continuation lines (` * ...`) which use 1 alignment space.
            if (line.charCodeAt(firstNonWs) === 42 /* '*' */) {
                continue;
            }

            const spaces = firstNonWs;
            if (spaces < 2) {
                continue;
            }
            spaceIndentedLines++;
            if (spaces < spaceIndents.min) spaceIndents.min = spaces;
            if (spaces % 4 === 2) spaceIndents.oddTwoCount++;
            if (spaces % 8 === 4) spaceIndents.oddFourCount++;

            if (prevSpaces !== null && spaces > prevSpaces) {
                const diff = spaces - prevSpaces;
                if (diff >= 2 && diff <= 8) {
                    incDeltas[diff] = (incDeltas[diff] || 0) + 1;
                }
            }
            prevSpaces = spaces;

            if (tabIndentedLines + spaceIndentedLines >= MAX_INDENTED_SAMPLES) break;
        }

        // YAML forbids hard tabs for indentation; always use soft tabs and detect the space width.
        if (yaml) {
            const tabSize = pickSpaceTabSize(incDeltas, spaceIndents, spaceIndentedLines, 2, true);
            return { useSoftTabs: true, tabSize };
        }

        // rAthena scripts (.txt / Untitled) require literal TABs in NPC/function/monster headers.
        // Keep hard tabs if the file uses any TAB or contains rAthena declarations.
        if (rathenaScript) {
            if (hasAnyTab || spaceIndentedLines < 2) {
                return defaults;
            }
            const samplePrefix = text.slice(0, Math.min(len, Math.max(sampleEnd, 65536)));
            if (samplePrefix.indexOf('\t') !== -1 || looksLikeRathenaScript(samplePrefix)) {
                return defaults;
            }
            const tabSize = pickSpaceTabSize(incDeltas, spaceIndents, spaceIndentedLines, 2, false);
            return { useSoftTabs: true, tabSize };
        }

        // Other code & config files (.conf, .cpp, .h, .lua, etc.): detect tabs vs spaces like Sublime Text.
        if (spaceIndentedLines === 0 && tabIndentedLines === 0) {
            return defaults;
        }
        if (spaceIndentedLines > tabIndentedLines) {
            const tabSize = pickSpaceTabSize(incDeltas, spaceIndents, spaceIndentedLines, 4, false);
            return { useSoftTabs: true, tabSize };
        }
        return { useSoftTabs: false, tabSize: 4 };
    }

    function applyIndentation(editorOrSession, fileName, explicitText) {
        if (!editorOrSession) return defaultIndentation(fileName);
        const session = typeof editorOrSession.getSession === 'function'
            ? editorOrSession.getSession()
            : editorOrSession;
        if (!session) return defaultIndentation(fileName);

        const text = typeof explicitText === 'string'
            ? explicitText
            : (typeof session.getValue === 'function' ? session.getValue() : '');
        const config = detectIndentation(text, fileName);

        if (typeof session.setUseSoftTabs === 'function') {
            session.setUseSoftTabs(config.useSoftTabs);
        }
        if (typeof session.setTabSize === 'function') {
            session.setTabSize(config.tabSize);
        }
        return config;
    }

    function stripYamlComment(line) {
        let inSingle = false;
        let inDouble = false;
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (inDouble) {
                if (ch === '\\') {
                    i++;
                } else if (ch === '"') {
                    inDouble = false;
                }
                continue;
            }
            if (inSingle) {
                if (ch === "'") {
                    if (line[i + 1] === "'") i++;
                    else inSingle = false;
                }
                continue;
            }
            if (ch === '"') {
                inDouble = true;
            } else if (ch === "'") {
                inSingle = true;
            } else if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
                return line.slice(0, i);
            }
        }
        return line;
    }

    function getYamlNextLineIndent(line, tab) {
        const match = typeof line === 'string' ? line.match(/^\s*/) : null;
        let indent = match ? match[0] : '';
        if (typeof line !== 'string') return indent;

        const cleaned = stripYamlComment(line).trimEnd();
        if (!cleaned) return indent;

        // Increase indent after block mapping keys (`Commands:`), block scalars (`Script: |`), or bare `-`.
        if (
            cleaned.endsWith(':')
            || /(?::|^\s*-)\s+[|>](?:[+-][1-9]?|[1-9][+-]?)?$/.test(cleaned)
            || /^\s*-$/.test(cleaned)
        ) {
            indent += (typeof tab === 'string' ? tab : '  ');
        }
        return indent;
    }

    return {
        isYamlFile,
        isCodeOrConfFile,
        isRathenaScriptFile,
        defaultIndentation,
        detectIndentation,
        applyIndentation,
        stripYamlComment,
        getYamlNextLineIndent
    };
});
