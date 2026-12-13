/**
 * rAthena Script Linter
 * Provides robust live syntax & structural checking for rAthena script files (.txt):
 *  - Context-aware comment (// and /* ... *\/), string, and brace ({ ... }) tracking
 *  - Full top-level NPC declaration validation:
 *      script, script(<state>), function, duplicate(<label>),
 *      shop, cashshop, itemshop, pointshop, marketshop, barter,
 *      warp, warp2, warp(<state>), warp2(<state>),
 *      monster, boss_monster, mapflag
 *  - NPC display name 24-character limit (ignoring # and :: unique ID suffixes)
 *  - Duplicate unique NPC / function name detection within the same file
 * Strictly operates only on .txt files in rAthena mode.
 */

function getEditorFileName(editor, explicitFileName) {
    if (typeof explicitFileName === "string" && explicitFileName.trim()) {
        return explicitFileName.trim();
    }
    if (explicitFileName && typeof explicitFileName === "object") {
        if (explicitFileName.name) return explicitFileName.name;
        if (explicitFileName.relativePath) return explicitFileName.relativePath;
        if (explicitFileName.fileHandle && explicitFileName.fileHandle.name) return explicitFileName.fileHandle.name;
    }
    if (!editor) return "";
    if (editor.fileName) return editor.fileName;
    if (editor.tab) {
        const tab = editor.tab;
        return tab.name || tab.relativePath || (tab.fileHandle && tab.fileHandle.name) || "";
    }
    const session = editor.getSession ? editor.getSession() : null;
    if (session) {
        if (session.fileName) return session.fileName;
        if (session.tab) {
            const tab = session.tab;
            return tab.name || tab.relativePath || (tab.fileHandle && tab.fileHandle.name) || "";
        }
    }
    if (typeof tabManager !== "undefined" && tabManager.tabs) {
        const matchingTab = tabManager.tabs.find(t => t.editor === editor);
        if (matchingTab) {
            return matchingTab.name || matchingTab.relativePath || (matchingTab.fileHandle && matchingTab.fileHandle.name) || "";
        }
        if (tabManager.activeTab && tabManager.activeTab.editor === editor) {
            return tabManager.activeTab.name || tabManager.activeTab.relativePath || (tabManager.activeTab.fileHandle && tabManager.activeTab.fileHandle.name) || "";
        }
    }
    return "";
}

(function (global) {
    const NPC_DISPLAY_NAME_MAX_LENGTH = 24;

    const VALID_STATES = new Set(["cloaked", "hidden", "disabled"]);

    const STATEFUL_TYPES = new Set([
        "script",
        "warp",
        "warp2",
        "shop",
        "cashshop",
        "itemshop",
        "pointshop",
        "marketshop",
        "barter"
    ]);

    const KNOWN_TOP_LEVEL_TYPES = new Set([
        "script",
        "duplicate",
        "shop",
        "cashshop",
        "itemshop",
        "pointshop",
        "marketshop",
        "barter",
        "warp",
        "warp2",
        "monster",
        "boss_monster",
        "mapflag"
    ]);

    const SHOP_TYPES = new Set([
        "shop",
        "cashshop",
        "itemshop",
        "pointshop",
        "marketshop"
    ]);

    const DIRECTION_CONSTANTS = new Set([
        "dir_north",
        "dir_northwest",
        "dir_west",
        "dir_southwest",
        "dir_south",
        "dir_southeast",
        "dir_east",
        "dir_northeast"
    ]);

    const MOB_SIZE_CONSTANTS = new Set([
        "size_small",
        "size_medium",
        "size_large"
    ]);

    const MOB_AI_CONSTANTS = new Set([
        "ai_none",
        "ai_attack",
        "ai_sphere",
        "ai_flora",
        "ai_zanzou",
        "ai_legion",
        "ai_faw",
        "ai_wavemode"
    ]);

    const RE_NON_NEG_INT = /^\d+$/;
    const RE_POS_INT = /^[1-9]\d*$/;
    const RE_MAP_NAME = /^[A-Za-z0-9_@.-]+$/;
    const RE_SPRITE = /^(?:-1|\d+|[A-Za-z0-9_]+)$/;
    const RE_ITEM_ID = /^(?:[1-9]\d*|[A-Za-z_][A-Za-z0-9_]*)$/;
    const RE_POINT_VAR = /^(?:##|#|@)?[A-Za-z_][A-Za-z0-9_]*$/;
    const RE_DISCOUNT_FLAG = /^(?:yes|no|0|1)$/i;
    const RE_SHOP_DISCOUNT = /^(?:yes|no)$/i;
    const RE_TOP_LEVEL_KEYWORD_2ND = /^(?:script|duplicate|shop|cashshop|itemshop|pointshop|marketshop|barter|warp|warp2|monster|boss_monster|mapflag)(?:\(|$)/i;

    /**
     * Strips inline block comments and // comments from a top-level header line
     * while tracking multi-line block comment state. Stops at the first '{'
     * outside comments so script bodies (and comments after '{') are scanned
     * by scanScriptBodySegment without losing block-comment state.
     */
    function stripTopLevelComments(line, state) {
        let out = "";
        let i = 0;
        const len = line.length;
        let firstBraceRawIdx = -1;

        while (i < len) {
            if (state.inBlockComment) {
                const closeIdx = line.indexOf("*/", i);
                if (closeIdx === -1) {
                    return { cleanLine: out, firstBraceRawIdx };
                }
                state.inBlockComment = false;
                i = closeIdx + 2;
                continue;
            }

            const ch = line[i];
            const next = i + 1 < len ? line[i + 1] : "";

            if (ch === "/" && next === "/") {
                break;
            }
            if (ch === "/" && next === "*") {
                state.inBlockComment = true;
                state.blockCommentStartRow = state.currentRow;
                i += 2;
                continue;
            }
            if (ch === "{") {
                firstBraceRawIdx = i;
                out += "{";
                break;
            }

            out += ch;
            i++;
        }

        return { cleanLine: out, firstBraceRawIdx };
    }

    /**
     * Scans a script code segment (starting at `startIdx`) to update brace depth
     * and block comment state, ignoring braces inside comments and string literals.
     */
    function scanScriptBodySegment(line, startIdx, state, annotations) {
        let i = startIdx;
        const len = line.length;
        let inString = false;

        while (i < len) {
            if (state.inBlockComment) {
                const closeIdx = line.indexOf("*/", i);
                if (closeIdx === -1) {
                    return;
                }
                state.inBlockComment = false;
                i = closeIdx + 2;
                continue;
            }

            const ch = line[i];
            const next = i + 1 < len ? line[i + 1] : "";

            if (inString) {
                if (ch === "\\") {
                    i += 2;
                    continue;
                }
                if (ch === "\"") {
                    inString = false;
                }
                i++;
                continue;
            }

            if (ch === "/" && next === "/") {
                return;
            }
            if (ch === "/" && next === "*") {
                state.inBlockComment = true;
                state.blockCommentStartRow = state.currentRow;
                i += 2;
                continue;
            }
            if (ch === "\"") {
                inString = true;
                i++;
                continue;
            }
            if (ch === "{") {
                if (state.braceDepth === 0) {
                    state.openBlockStartRow = state.currentRow;
                }
                state.braceDepth++;
            } else if (ch === "}") {
                state.braceDepth--;
                if (state.braceDepth < 0) {
                    annotations.push({
                        row: state.currentRow,
                        column: i,
                        text: "rAthena Error: Unexpected closing brace '}' without a matching '{'.",
                        type: "error"
                    });
                    state.braceDepth = 0;
                } else if (state.braceDepth === 0) {
                    state.openBlockStartRow = -1;
                }
            }
            i++;
        }
    }

    /**
     * Splits a trimmed top-level line into up to 4 columns using literal TABs,
     * mirroring rAthena's npc_parsesrcfile sscanf("%[^\t]\t%[^\t]\t%[^\t]\t%[^\r\n]").
     * Consecutive TABs between columns are collapsed as in rAthena's parser,
     * while spaces alone NEVER act as column separators.
     */
    function splitHeaderColumns(line) {
        const trimmedStart = line.replace(/^[ \t]+/, "");
        const trimmedEnd = trimmedStart.replace(/[ \t]+$/, "");
        const parts = [];
        let i = 0;
        const len = trimmedEnd.length;

        for (let col = 0; col < 3 && i < len; col++) {
            const tabIdx = trimmedEnd.indexOf("\t", i);
            if (tabIdx === -1) {
                parts.push(trimmedEnd.slice(i));
                return parts;
            }
            parts.push(trimmedEnd.slice(i, tabIdx));
            i = tabIdx + 1;
            // rAthena's sscanf \t skips subsequent horizontal whitespace after a literal TAB
            while (i < len && (trimmedEnd[i] === "\t" || trimmedEnd[i] === " ")) {
                i++;
            }
        }

        if (i < len) {
            parts.push(trimmedEnd.slice(i));
        }
        return parts;
    }

    /**
     * Determines whether a top-level non-empty line looks like an rAthena declaration
     * (either properly tab-separated or mistakenly space-separated).
     */
    function isHeaderCandidateLine(cleanLine) {
        const trimmed = cleanLine.trim();
        if (!trimmed) return false;
        if (cleanLine.includes("\t")) return true;

        const wsTokens = trimmed.split(/\s+/);
        const first = wsTokens[0] || "";
        const second = wsTokens[1] || "";

        if (/^function$/i.test(first)) return true;
        if (first === "-" && wsTokens.length >= 2) return true;
        if (first.includes(",") && wsTokens.length >= 2) return true;
        if (second && RE_TOP_LEVEL_KEYWORD_2ND.test(second)) return true;

        return false;
    }

    /**
     * Parses an NPC name into its visible display part (ignoring # and :: IDs)
     * and its unique script identifier, following rAthena's npc_parsename rules.
     */
    function parseNpcNameInfo(rawName) {
        const name = (rawName || "").trim();
        const hashIdx = name.indexOf("#");
        const doubleColonIdx = name.indexOf("::");

        let idStart = -1;
        if (hashIdx !== -1 && doubleColonIdx !== -1) {
            idStart = Math.min(hashIdx, doubleColonIdx);
        } else if (hashIdx !== -1) {
            idStart = hashIdx;
        } else if (doubleColonIdx !== -1) {
            idStart = doubleColonIdx;
        }

        const displayName = idStart === -1 ? name : name.slice(0, idStart);
        const uniqueName = doubleColonIdx !== -1 ? name.slice(doubleColonIdx + 2) : name;

        return {
            full: name,
            displayName,
            uniqueName,
            hasDoubleColon: doubleColonIdx !== -1
        };
    }

    function validateNpcName(rawName, row, annotations, seenNpcNames, declarationKind) {
        const trimmed = (rawName || "").trim();
        if (!trimmed) {
            annotations.push({
                row,
                column: 0,
                text: "rAthena Error: Missing NPC name (column 3).",
                type: "error"
            });
            return null;
        }

        const info = parseNpcNameInfo(trimmed);

        if (info.hasDoubleColon && info.uniqueName.trim() === "") {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Missing unique NPC identifier after '::' in '${trimmed}'.`,
                type: "error"
            });
        }

        // Enforce 24-character limit on the display name ONLY (ignoring #... and ::... IDs)
        if (info.displayName.length > NPC_DISPLAY_NAME_MAX_LENGTH) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Warning: NPC display name "${info.displayName}" is ${info.displayName.length} characters (max ${NPC_DISPLAY_NAME_MAX_LENGTH}; '#' and '::' IDs are ignored).`,
                type: "warning"
            });
        }

        if (seenNpcNames && info.uniqueName) {
            const key = info.uniqueName.toLowerCase();
            if (seenNpcNames.has(key)) {
                const prev = seenNpcNames.get(key);
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Warning: Duplicate NPC unique name '${info.uniqueName}' (already defined on line ${prev.row + 1}). Use '#tag' or '::unique_id' to distinguish duplicates.`,
                    type: "warning"
                });
            } else {
                seenNpcNames.set(key, { row, kind: declarationKind, name: info.uniqueName });
            }
        }

        return info;
    }

    function isValidSprite(token) {
        if (!token) return false;
        return RE_SPRITE.test(token);
    }

    function isValidItemId(token) {
        if (!token) return false;
        return RE_ITEM_ID.test(token);
    }

    function validateMapXYDirLocation(loc, row, annotations, allowFloating, typeLabel) {
        if (!loc) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Missing location in '${typeLabel}' header. Expected: map,x,y,dir${allowFloating ? " or '-'" : ""}.`,
                type: "error"
            });
            return false;
        }

        if (loc.includes(" ")) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Spaces are not allowed in location '${loc}'. Use a literal TAB to separate location from '${typeLabel}'.`,
                type: "error"
            });
            return false;
        }

        if (loc === "-") {
            if (!allowFloating) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: '${typeLabel}' cannot use floating location '-'. Expected: map,x,y,dir.`,
                    type: "error"
                });
                return false;
            }
            return true;
        }

        const parts = loc.split(",");
        if (parts.length < 4) {
            const missingLabels = ["map", "x", "y", "faceDirection"];
            const missing = missingLabels.slice(parts.length).join(", ");
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Incomplete location '${loc}' — missing ${missing}. Expected: map,x,y,dir.`,
                type: "error"
            });
            return false;
        }
        if (parts.length > 4) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Too many components in location '${loc}'. Expected: map,x,y,dir.`,
                type: "error"
            });
            return false;
        }

        const [mapName, xStr, yStr, dirStr] = parts;
        let ok = true;

        if (!mapName) {
            annotations.push({ row, column: 0, text: "rAthena Error: Missing map name in location. Expected: map,x,y,dir.", type: "error" });
            ok = false;
        } else if (!RE_MAP_NAME.test(mapName)) {
            annotations.push({ row, column: 0, text: `rAthena Error: Invalid map name '${mapName}' in location.`, type: "error" });
            ok = false;
        }

        if (!xStr || !RE_NON_NEG_INT.test(xStr)) {
            annotations.push({ row, column: 0, text: `rAthena Error: Invalid X coordinate '${xStr || ""}'. Expected a non-negative integer.`, type: "error" });
            ok = false;
        }

        if (!yStr || !RE_NON_NEG_INT.test(yStr)) {
            annotations.push({ row, column: 0, text: `rAthena Error: Invalid Y coordinate '${yStr || ""}'. Expected a non-negative integer.`, type: "error" });
            ok = false;
        }

        if (!dirStr) {
            annotations.push({ row, column: 0, text: "rAthena Error: Missing facing direction in location. Expected: map,x,y,dir (0-7 or DIR_*).", type: "error" });
            ok = false;
        } else if (RE_NON_NEG_INT.test(dirStr)) {
            const dirVal = parseInt(dirStr, 10);
            if (dirVal > 7) {
                annotations.push({ row, column: 0, text: `rAthena Warning: Facing direction '${dirStr}' is outside standard range 0-7.`, type: "warning" });
            }
        } else if (!DIRECTION_CONSTANTS.has(dirStr.toLowerCase())) {
            annotations.push({ row, column: 0, text: `rAthena Error: Invalid facing direction '${dirStr}'. Expected 0-7 or a DIR_* constant.`, type: "error" });
            ok = false;
        }

        return ok;
    }

    function validateMonsterLocation(loc, row, annotations, typeLabel) {
        if (!loc || loc === "-") {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: '${typeLabel}' requires a map name (cannot be '-'). Expected: map[,x,y[,xs,ys]].`,
                type: "error"
            });
            return false;
        }
        if (loc.includes(" ")) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Spaces are not allowed in '${typeLabel}' location '${loc}'. Use a literal TAB separator.`,
                type: "error"
            });
            return false;
        }

        const parts = loc.split(",");
        if (parts.length !== 1 && parts.length !== 3 && parts.length !== 5) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Invalid '${typeLabel}' location '${loc}'. Expected: map, map,x,y, or map,x,y,xs,ys.`,
                type: "error"
            });
            return false;
        }

        if (!parts[0] || !RE_MAP_NAME.test(parts[0])) {
            annotations.push({ row, column: 0, text: `rAthena Error: Invalid map name '${parts[0] || ""}' in '${typeLabel}' spawn.`, type: "error" });
            return false;
        }

        const labels = ["map", "x", "y", "xs", "ys"];
        for (let idx = 1; idx < parts.length; idx++) {
            if (!parts[idx] || !RE_NON_NEG_INT.test(parts[idx])) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid '${labels[idx]}' value '${parts[idx] || ""}' in '${typeLabel}' location. Expected a non-negative integer.`,
                    type: "error"
                });
                return false;
            }
        }
        return true;
    }

    /**
     * Parses column 2 (declaration type), supporting duplicate(<label>) and <type>(<state>).
     */
    function parseTypeColumn(rawType, row, annotations) {
        const trimmed = (rawType || "").trim();
        if (!trimmed) {
            annotations.push({
                row,
                column: 0,
                text: "rAthena Error: Missing NPC/declaration type (column 2), e.g. script, duplicate(<name>), shop, itemshop, warp, monster, mapflag.",
                type: "error"
            });
            return null;
        }

        // Handle duplicate(<source>) first because <source> is allowed to contain spaces
        if (/^duplicate\b/i.test(trimmed)) {
            const dupMatch = trimmed.match(/^duplicate\(([^)]*)\)(.*)$/i);
            if (!dupMatch) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Malformed duplicate syntax '${trimmed}'. Expected: duplicate(<source NPC name>).`,
                    type: "error"
                });
                return null;
            }
            const sourceLabel = dupMatch[1].trim();
            const trailing = dupMatch[2].trim();
            if (!sourceLabel) {
                annotations.push({
                    row,
                    column: 0,
                    text: "rAthena Error: Missing source NPC label inside 'duplicate(...)'.",
                    type: "error"
                });
                return null;
            }
            if (trailing) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Unexpected text '${trailing}' after 'duplicate(${sourceLabel})'. Use a literal TAB to separate the NPC name.`,
                    type: "error"
                });
                return null;
            }
            return { baseType: "duplicate", state: null, duplicateSource: sourceLabel };
        }

        // All non-duplicate types cannot contain spaces
        if (trimmed.includes(" ")) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Spaces are not allowed in the type column ('${trimmed}'). Use a literal TAB to separate columns.`,
                type: "error"
            });
            return null;
        }

        // Parse optional (<state>) modifier such as script(CLOAKED), warp(DISABLED)
        const parenIdx = trimmed.indexOf("(");
        let baseType = trimmed.toLowerCase();
        let stateMod = null;

        if (parenIdx !== -1 || trimmed.includes(")")) {
            const stateMatch = trimmed.match(/^([A-Za-z0-9_]+)\(([^()]*)\)$/);
            if (!stateMatch) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Malformed type modifier in '${trimmed}'. Expected: <type>(CLOAKED|HIDDEN|DISABLED).`,
                    type: "error"
                });
                return null;
            }
            baseType = stateMatch[1].toLowerCase();
            stateMod = stateMatch[2].trim().toLowerCase();

            if (!KNOWN_TOP_LEVEL_TYPES.has(baseType)) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Unknown declaration type '${stateMatch[1]}'. Valid types: script, duplicate(<name>), shop, cashshop, itemshop, pointshop, marketshop, barter, warp, warp2, monster, boss_monster, mapflag.`,
                    type: "error"
                });
                return null;
            }

            if (!STATEFUL_TYPES.has(baseType)) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Declaration type '${baseType}' does not accept a (<state>) modifier.`,
                    type: "error"
                });
                return null;
            }

            if (!stateMod || !VALID_STATES.has(stateMod)) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid NPC state '${stateMatch[2]}' in '${trimmed}'. Expected: CLOAKED, HIDDEN, or DISABLED.`,
                    type: "error"
                });
                return null;
            }
        } else if (!KNOWN_TOP_LEVEL_TYPES.has(baseType)) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Unknown declaration type '${trimmed}'. Valid types: script, duplicate(<name>), shop, cashshop, itemshop, pointshop, marketshop, barter, warp, warp2, monster, boss_monster, mapflag.`,
                type: "error"
            });
            return null;
        }

        return { baseType, state: stateMod, duplicateSource: null };
    }

    function validateShopData(shopType, rawData, row, annotations) {
        const data = (rawData || "").trim();
        if (!data) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Missing sprite and item list for '${shopType}'.`,
                type: "error"
            });
            return;
        }
        if (data.includes("{")) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: '${shopType}' NPC cannot contain a '{ ... }' script body.`,
                type: "error"
            });
            return;
        }
        if (/\s/.test(data)) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Spaces are not allowed inside '${shopType}' data (column 4).`,
                type: "error"
            });
            return;
        }
        if (data.endsWith(",")) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Trailing comma ',' in '${shopType}' item list.`,
                type: "error"
            });
            return;
        }

        const parts = data.split(",");
        if (parts.some(p => p === "")) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Empty entry ',,' in '${shopType}' definition.`,
                type: "error"
            });
            return;
        }

        // Part 0: Sprite ID
        if (!isValidSprite(parts[0])) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Invalid sprite ID '${parts[0]}' in '${shopType}'. Expected sprite constant, positive number, or '-1'.`,
                type: "error"
            });
            return;
        }

        let itemStartIdx = 1;

        if (shopType === "itemshop") {
            if (parts.length < 3) {
                annotations.push({
                    row,
                    column: 0,
                    text: "rAthena Error: Incomplete 'itemshop' definition. Expected: <sprite>,<costItemID>[:<discount>],<itemID>:<price>[,...]",
                    type: "error"
                });
                return;
            }
            const costParts = parts[1].split(":");
            if (costParts.length > 2) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid currency field '${parts[1]}' in 'itemshop'. Expected '<costItemID>' or '<costItemID>:<yes|no|0|1>'.`,
                    type: "error"
                });
                return;
            }
            if (!isValidItemId(costParts[0])) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid currency item ID '${costParts[0]}' in 'itemshop'.`,
                    type: "error"
                });
                return;
            }
            if (costParts.length === 2 && !RE_DISCOUNT_FLAG.test(costParts[1])) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid cost/discount '${parts[1]}' in 'itemshop'. Expected '<costItemID>[:<yes|no|0|1>]' before the item list (did you forget the currency item ID?).`,
                    type: "error"
                });
                return;
            }
            itemStartIdx = 2;
        } else if (shopType === "pointshop") {
            if (parts.length < 3) {
                annotations.push({
                    row,
                    column: 0,
                    text: "rAthena Error: Incomplete 'pointshop' definition. Expected: <sprite>,<costVariable>[:<discount>],<itemID>:<price>[,...]",
                    type: "error"
                });
                return;
            }
            const costParts = parts[1].split(":");
            if (costParts.length > 2) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid currency variable field '${parts[1]}' in 'pointshop'. Expected '<costVariable>[:<yes|no|0|1>]'.`,
                    type: "error"
                });
                return;
            }
            const costVar = costParts[0];
            if (RE_NON_NEG_INT.test(costVar)) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: 'pointshop' requires a variable name for currency, not numeric ID '${costVar}' (did you mean 'itemshop'?).`,
                    type: "error"
                });
                return;
            }
            if (costVar.endsWith("$")) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: 'pointshop' currency variable '${costVar}' must be an integer variable, not a string variable ('$').`,
                    type: "error"
                });
                return;
            }
            if (costVar.startsWith(".") || costVar.startsWith("$") || costVar.startsWith("'") || !RE_POINT_VAR.test(costVar)) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid 'pointshop' currency variable '${costVar}'. Only permanent/temporary character or account integer variables (var, @var, #var, ##var) are supported.`,
                    type: "error"
                });
                return;
            }
            if (costParts.length === 2 && !RE_DISCOUNT_FLAG.test(costParts[1])) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid discount flag '${costParts[1]}' in 'pointshop' currency '${parts[1]}'. Expected: yes, no, 0, or 1.`,
                    type: "error"
                });
                return;
            }
            itemStartIdx = 2;
        } else {
            // shop, cashshop, marketshop: optional yes/no discount flag in parts[1]
            if (parts.length > 1 && RE_SHOP_DISCOUNT.test(parts[1])) {
                itemStartIdx = 2;
            }
        }

        if (itemStartIdx >= parts.length) {
            const sample = shopType === "marketshop" ? "<itemID>:<price>:<stock>" : "<itemID>:<price>";
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: '${shopType}' requires at least one '${sample}' entry.`,
                type: "error"
            });
            return;
        }

        // Validate every item entry
        for (let idx = itemStartIdx; idx < parts.length; idx++) {
            const entry = parts[idx];
            const fields = entry.split(":");

            if (shopType === "marketshop") {
                if (fields.length !== 3) {
                    annotations.push({
                        row,
                        column: 0,
                        text: `rAthena Error: Invalid 'marketshop' item '${entry}'. Expected '<itemID>:<price>:<stock>' (use -1 for unlimited stock).`,
                        type: "error"
                    });
                    return;
                }
                const [itemId, priceStr, stockStr] = fields;
                if (!isValidItemId(itemId)) {
                    annotations.push({ row, column: 0, text: `rAthena Error: Invalid item ID '${itemId}' in 'marketshop'.`, type: "error" });
                    return;
                }
                if (priceStr !== "-1" && !RE_NON_NEG_INT.test(priceStr)) {
                    annotations.push({ row, column: 0, text: `rAthena Error: Invalid price '${priceStr}' for item '${itemId}' in 'marketshop'. Expected '-1' or integer >= 0.`, type: "error" });
                    return;
                }
                if (stockStr !== "-1" && !RE_NON_NEG_INT.test(stockStr)) {
                    annotations.push({ row, column: 0, text: `rAthena Error: Invalid stock '${stockStr}' for item '${itemId}' in 'marketshop'. Expected '-1' (unlimited) or integer >= 0.`, type: "error" });
                    return;
                }
            } else {
                if (fields.length !== 2) {
                    const hint = fields.length === 3 ? " (use 'marketshop' for '<itemID>:<price>:<stock>')" : "";
                    annotations.push({
                        row,
                        column: 0,
                        text: `rAthena Error: Invalid '${shopType}' item '${entry}'. Expected '<itemID>:<price>'${hint}.`,
                        type: "error"
                    });
                    return;
                }
                const [itemId, priceStr] = fields;
                if (!isValidItemId(itemId)) {
                    annotations.push({ row, column: 0, text: `rAthena Error: Invalid item ID '${itemId}' in '${shopType}'.`, type: "error" });
                    return;
                }
                if (shopType === "shop") {
                    if (priceStr !== "-1" && !RE_NON_NEG_INT.test(priceStr)) {
                        annotations.push({ row, column: 0, text: `rAthena Error: Invalid price '${priceStr}' for item '${itemId}' in 'shop'. Expected '-1' (DB buy price) or integer >= 0.`, type: "error" });
                        return;
                    }
                } else {
                    // cashshop, itemshop, pointshop disallow -1
                    if (priceStr === "-1") {
                        annotations.push({
                            row,
                            column: 0,
                            text: `rAthena Error: '${shopType}' does not support price '-1' for item '${itemId}'. Specify an explicit price (>= 0).`,
                            type: "error"
                        });
                        return;
                    }
                    if (!RE_NON_NEG_INT.test(priceStr)) {
                        annotations.push({
                            row,
                            column: 0,
                            text: `rAthena Error: Invalid price '${priceStr}' for item '${itemId}' in '${shopType}'. Expected an integer >= 0.`,
                            type: "error"
                        });
                        return;
                    }
                }
            }
        }
    }

    function validateWarpData(warpType, rawData, row, annotations) {
        const data = (rawData || "").trim();
        if (!data) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Missing destination data for '${warpType}'. Expected: <spanX>,<spanY>,<toMap>,<toX>,<toY>.`,
                type: "error"
            });
            return;
        }
        if (data.includes("{")) {
            annotations.push({ row, column: 0, text: `rAthena Error: '${warpType}' NPC cannot contain a '{ ... }' script body.`, type: "error" });
            return;
        }
        if (/\s/.test(data)) {
            annotations.push({ row, column: 0, text: `rAthena Error: Spaces are not allowed in '${warpType}' parameters ('${data}').`, type: "error" });
            return;
        }

        const parts = data.split(",");
        if (parts.length !== 5) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Invalid '${warpType}' parameters '${data}'. Expected 5 fields: <spanX>,<spanY>,<toMap>,<toX>,<toY>.`,
                type: "error"
            });
            return;
        }

        const [spanX, spanY, toMap, toX, toY] = parts;
        if (!RE_NON_NEG_INT.test(spanX) || !RE_NON_NEG_INT.test(spanY)) {
            annotations.push({ row, column: 0, text: `rAthena Error: Invalid warp trigger span '${spanX},${spanY}'. Expected non-negative integers.`, type: "error" });
            return;
        }
        if (!toMap || !RE_MAP_NAME.test(toMap)) {
            annotations.push({ row, column: 0, text: `rAthena Error: Invalid destination map '${toMap || ""}' in '${warpType}'.`, type: "error" });
            return;
        }
        if (!RE_NON_NEG_INT.test(toX) || !RE_NON_NEG_INT.test(toY)) {
            annotations.push({ row, column: 0, text: `rAthena Error: Invalid destination coordinates '${toX},${toY}' in '${warpType}'. Expected non-negative integers.`, type: "error" });
        }
    }

    function validateMonsterData(mobType, rawMobName, rawData, row, annotations) {
        const mobNameTrimmed = (rawMobName || "").trim();
        if (!mobNameTrimmed) {
            annotations.push({ row, column: 0, text: `rAthena Error: Missing monster name (column 3) in '${mobType}'.`, type: "error" });
            return;
        }

        // Monster name may have optional ",<level>"
        const commaIdx = mobNameTrimmed.lastIndexOf(",");
        let displayMobName = mobNameTrimmed;
        if (commaIdx !== -1) {
            const lvlPart = mobNameTrimmed.slice(commaIdx + 1).trim();
            displayMobName = mobNameTrimmed.slice(0, commaIdx);
            if (!RE_POS_INT.test(lvlPart)) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid custom monster level '${lvlPart}' in '${mobNameTrimmed}'. Expected a positive integer.`,
                    type: "error"
                });
            }
        }
        if (displayMobName.length > NPC_DISPLAY_NAME_MAX_LENGTH) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Warning: Monster display name "${displayMobName}" is ${displayMobName.length} characters (max ${NPC_DISPLAY_NAME_MAX_LENGTH}).`,
                type: "warning"
            });
        }

        const data = (rawData || "").trim();
        if (!data) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Missing spawn data for '${mobType}'. Expected: <mobID>,<amount>[,<delay1>[,<delay2>[,<event>[,<size>[,<ai>]]]]].`,
                type: "error"
            });
            return;
        }
        if (data.includes("{")) {
            annotations.push({ row, column: 0, text: `rAthena Error: '${mobType}' declaration cannot contain a '{ ... }' script body.`, type: "error" });
            return;
        }

        const parts = data.split(",").map(p => p.trim());
        if (parts.length < 2 || parts.length > 7) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Invalid '${mobType}' parameters. Expected 2 to 7 comma-separated values: <mobID>,<amount>[,<delay1>[,<delay2>[,<event>[,<size>[,<ai>]]]]].`,
                type: "error"
            });
            return;
        }

        const [mobId, amount, delay1, delay2, eventName, mobSize, mobAi] = parts;
        if (!isValidItemId(mobId)) {
            annotations.push({ row, column: 0, text: `rAthena Error: Invalid monster ID '${mobId}' in '${mobType}'.`, type: "error" });
            return;
        }
        if (!RE_POS_INT.test(amount)) {
            annotations.push({ row, column: 0, text: `rAthena Error: Invalid monster spawn amount '${amount}'. Expected a positive integer.`, type: "error" });
            return;
        }
        if (delay1 !== undefined && delay1 !== "" && !RE_NON_NEG_INT.test(delay1)) {
            annotations.push({ row, column: 0, text: `rAthena Error: Invalid respawn delay1 '${delay1}'. Expected milliseconds (integer >= 0).`, type: "error" });
            return;
        }
        if (delay2 !== undefined && delay2 !== "" && !RE_NON_NEG_INT.test(delay2)) {
            annotations.push({ row, column: 0, text: `rAthena Error: Invalid respawn delay2 '${delay2}'. Expected milliseconds (integer >= 0).`, type: "error" });
            return;
        }
        if (eventName !== undefined && eventName !== "" && eventName !== "0" && !eventName.includes("::")) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Warning: Monster death event '${eventName}' should use 'NPCName::OnEventName' format.`,
                type: "warning"
            });
        }
        if (mobSize !== undefined && mobSize !== "") {
            const isNumSize = /^[0-2]$/.test(mobSize);
            if (!isNumSize && !MOB_SIZE_CONSTANTS.has(mobSize.toLowerCase())) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid monster size '${mobSize}'. Expected 0-2 or Size_Small, Size_Medium, Size_Large.`,
                    type: "error"
                });
                return;
            }
        }
        if (mobAi !== undefined && mobAi !== "") {
            const isNumAi = /^[0-7]$/.test(mobAi);
            if (!isNumAi && !MOB_AI_CONSTANTS.has(mobAi.toLowerCase())) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid monster AI '${mobAi}'. Expected 0-7 or AI_NONE..AI_WAVEMODE.`,
                    type: "error"
                });
            }
        }
    }

    function validateDuplicateData(sourceLabel, isFloating, rawData, nameInfo, row, annotations, pendingDuplicateChecks) {
        if (nameInfo && nameInfo.uniqueName && nameInfo.uniqueName.toLowerCase() === sourceLabel.toLowerCase()) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: NPC cannot duplicate itself ('${sourceLabel}').`,
                type: "error"
            });
        }

        const data = (rawData || "").trim();
        if (!data) {
            annotations.push({
                row,
                column: 0,
                text: "rAthena Error: Missing sprite ID or warp span (column 4) in 'duplicate'. Expected: <sprite>, <sprite>,<triggerX>,<triggerY>, or <spanX>,<spanY>.",
                type: "error"
            });
            return;
        }
        if (data.includes("{")) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: 'duplicate(${sourceLabel})' cannot define a '{ ... }' script body; it inherits code from its source.`,
                type: "error"
            });
            return;
        }
        if (/\s/.test(data)) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Spaces are not allowed in column 4 of 'duplicate(${sourceLabel})'.`,
                type: "error"
            });
            return;
        }
        if (data.endsWith(",")) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Trailing comma ',' in 'duplicate(${sourceLabel})' definition.`,
                type: "error"
            });
            return;
        }

        const parts = data.split(",");
        if (parts.length === 1) {
            if (!isValidSprite(parts[0])) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid sprite ID '${parts[0]}' in 'duplicate(${sourceLabel})'.`,
                    type: "error"
                });
                return;
            }
            pendingDuplicateChecks.push({ row, sourceLabel, argCount: 1, isFloating });
        } else if (parts.length === 2) {
            // Warp/warp2 duplicate: <spanX>,<spanY>
            if (isFloating) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Warp duplicate '<spanX>,<spanY>' cannot use floating location '-'. (For NPC trigger area, specify '<sprite>,<triggerX>,<triggerY>'.)`,
                    type: "error"
                });
                return;
            }
            if (!RE_NON_NEG_INT.test(parts[0]) || !RE_NON_NEG_INT.test(parts[1])) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid parameters '${data}' in 'duplicate(${sourceLabel})'. Expected '<spanX>,<spanY>' (integers for warps) or '<sprite>,<triggerX>,<triggerY>' (for trigger NPCs).`,
                    type: "error"
                });
                return;
            }
            pendingDuplicateChecks.push({ row, sourceLabel, argCount: 2, isFloating });
        } else if (parts.length === 3) {
            // Script NPC duplicate with trigger area: <sprite>,<triggerX>,<triggerY>
            if (!isValidSprite(parts[0])) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid sprite ID '${parts[0]}' in 'duplicate(${sourceLabel})'.`,
                    type: "error"
                });
                return;
            }
            if (!RE_NON_NEG_INT.test(parts[1]) || !RE_NON_NEG_INT.test(parts[2])) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid trigger area '${parts[1]},${parts[2]}' in 'duplicate(${sourceLabel})'. Expected non-negative integers.`,
                    type: "error"
                });
                return;
            }
            pendingDuplicateChecks.push({ row, sourceLabel, argCount: 3, isFloating });
        } else {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Too many parameters '${data}' in 'duplicate(${sourceLabel})'. Expected: <sprite>, <sprite>,<triggerX>,<triggerY>, or <spanX>,<spanY>.`,
                type: "error"
            });
        }
    }

    function validateScriptData(rawData, row, annotations) {
        const data = (rawData || "").trim();
        const braceIdx = data.indexOf("{");

        if (braceIdx === -1) {
            annotations.push({
                row,
                column: 0,
                text: "rAthena Error: Script NPC header is missing opening '{'. Expected: <sprite>,{ or <sprite>,<triggerX>,<triggerY>,{",
                type: "error"
            });
            return -1;
        }

        const beforeBrace = data.slice(0, braceIdx).trim();
        if (!beforeBrace) {
            annotations.push({
                row,
                column: 0,
                text: "rAthena Error: Missing sprite ID before '{'. Expected: <sprite>,{ (or '-1,{' for floating NPCs).",
                type: "error"
            });
            return braceIdx;
        }

        if (!beforeBrace.endsWith(",")) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Missing comma ',' before '{' in script header ('${beforeBrace}{'). Expected: <sprite>,{`,
                type: "error"
            });
            return braceIdx;
        }

        const metaStr = beforeBrace.slice(0, -1).trim();
        if (!metaStr) {
            annotations.push({
                row,
                column: 0,
                text: "rAthena Error: Missing sprite ID before ',{'. Expected: <sprite>,{",
                type: "error"
            });
            return braceIdx;
        }

        if (/\s/.test(metaStr)) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Spaces are not allowed in sprite/trigger parameters ('${metaStr}').`,
                type: "error"
            });
            return braceIdx;
        }

        const parts = metaStr.split(",");
        if (parts.length === 1) {
            if (!isValidSprite(parts[0])) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid sprite ID '${parts[0]}' in script header. Expected sprite constant, positive number, or '-1'.`,
                    type: "error"
                });
            }
        } else if (parts.length === 3) {
            if (!isValidSprite(parts[0])) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid sprite ID '${parts[0]}' in script header.`,
                    type: "error"
                });
            }
            if (!RE_NON_NEG_INT.test(parts[1]) || !RE_NON_NEG_INT.test(parts[2])) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Invalid trigger area '${parts[1]},${parts[2]}'. Expected non-negative integers: <sprite>,<triggerX>,<triggerY>,{`,
                    type: "error"
                });
            }
        } else if (parts.length === 2) {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Incomplete trigger area '${metaStr}'. Expected: <sprite>,{ or <sprite>,<triggerX>,<triggerY>,{`,
                type: "error"
            });
        } else {
            annotations.push({
                row,
                column: 0,
                text: `rAthena Error: Too many parameters '${metaStr}' before '{'. Expected: <sprite>,{ or <sprite>,<triggerX>,<triggerY>,{`,
                type: "error"
            });
        }

        return braceIdx;
    }

    /**
     * Pure rAthena script linter: analyzes script source text and returns Ace annotations.
     */
    function lintRathenaScript(code) {
        const lines = (code || "").split(/\r?\n/);
        const annotations = [];
        const seenNpcNames = new Map();
        const seenFunctions = new Map();
        const pendingDuplicateChecks = [];

        const state = {
            inBlockComment: false,
            blockCommentStartRow: -1,
            braceDepth: 0,
            openBlockStartRow: -1,
            currentRow: 0
        };

        for (let row = 0; row < lines.length; row++) {
            state.currentRow = row;
            const rawLine = lines[row];

            // Inside a { ... } script/function block: only track comments, strings, and brace depth
            if (state.braceDepth > 0) {
                scanScriptBodySegment(rawLine, 0, state, annotations);
                continue;
            }

            // At top level (braceDepth === 0): strip comments up to first '{'
            const { cleanLine, firstBraceRawIdx } = stripTopLevelComments(rawLine, state);
            const trimmed = cleanLine.trim();
            if (!trimmed) continue;

            // Orphan closing brace at top level
            if (trimmed.startsWith("}")) {
                annotations.push({
                    row,
                    column: rawLine.indexOf("}"),
                    text: "rAthena Error: Unexpected closing brace '}' at top level without a matching '{'.",
                    type: "error"
                });
                continue;
            }

            // Ignore non-declaration lines (e.g. plain text files) unless they look like a declaration
            if (!isHeaderCandidateLine(cleanLine)) {
                if (firstBraceRawIdx !== -1) {
                    scanScriptBodySegment(rawLine, firstBraceRawIdx, state, annotations);
                }
                continue;
            }

            const cols = splitHeaderColumns(cleanLine);
            const w1 = (cols[0] || "").trim();
            const w2 = (cols[1] || "").trim();
            const w3 = (cols[2] || "").trim();
            const w4 = cols.length >= 4 ? cols[3] : "";

            // Track script body opening on rawLine starting at the true outside-comment '{'
            const syncScriptBracesFromRawLine = () => {
                if (firstBraceRawIdx !== -1) {
                    scanScriptBodySegment(rawLine, firstBraceRawIdx, state, annotations);
                }
            };

            // 1. Function declaration: function<TAB>script<TAB><Name><TAB>{
            if (/^function\b/i.test(w1)) {
                if (w1.includes(" ")) {
                    annotations.push({
                        row,
                        column: 0,
                        text: `rAthena Error: Missing literal TAB after 'function' in '${w1}'. Expected: function<TAB>script<TAB><Name><TAB>{`,
                        type: "error"
                    });
                    syncScriptBracesFromRawLine();
                    continue;
                }
                if (cols.length < 4) {
                    annotations.push({
                        row,
                        column: 0,
                        text: `rAthena Error: Function header requires 3 literal TAB separators (found ${cols.length - 1}). Expected: function<TAB>script<TAB><Name><TAB>{`,
                        type: "error"
                    });
                    syncScriptBracesFromRawLine();
                    continue;
                }
                if (w2.toLowerCase() !== "script") {
                    annotations.push({
                        row,
                        column: 0,
                        text: `rAthena Error: Function header expects 'script' in column 2 (found '${w2}'). Expected: function<TAB>script<TAB><Name><TAB>{`,
                        type: "error"
                    });
                }
                if (!w3) {
                    annotations.push({
                        row,
                        column: 0,
                        text: "rAthena Error: Missing function name (column 3).",
                        type: "error"
                    });
                } else {
                    const fnKey = w3.toLowerCase();
                    if (seenFunctions.has(fnKey)) {
                        annotations.push({
                            row,
                            column: 0,
                            text: `rAthena Warning: Duplicate function name '${w3}' (already defined on line ${seenFunctions.get(fnKey) + 1}).`,
                            type: "warning"
                        });
                    } else {
                        seenFunctions.set(fnKey, row);
                    }
                }
                const w4Trim = w4.trim();
                if (!w4Trim.startsWith("{")) {
                    annotations.push({
                        row,
                        column: 0,
                        text: "rAthena Error: Function header column 4 must start directly with '{' (no sprite ID or leading comma). Expected: function<TAB>script<TAB><Name><TAB>{",
                        type: "error"
                    });
                }
                syncScriptBracesFromRawLine();
                continue;
            }

            // 2. Check for spaces in column 1 (location never allows spaces; usually a missing TAB)
            if (w1.includes(" ")) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Spaces are not allowed in the location field ('${w1}'). Use a literal TAB to separate columns.`,
                    type: "error"
                });
                syncScriptBracesFromRawLine();
                continue;
            }

            // 3. Check minimum TAB columns before parsing w2
            if (cols.length < 3) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: Header requires literal TABs as separators (found ${cols.length - 1} TAB${cols.length - 1 === 1 ? "" : "s"}). Expected: map,x,y,dir<TAB>type<TAB>name<TAB>data`,
                    type: "error"
                });
                syncScriptBracesFromRawLine();
                continue;
            }

            // 4. Validate column 2 (declaration type)
            const typeInfo = parseTypeColumn(w2, row, annotations);
            if (!typeInfo) {
                syncScriptBracesFromRawLine();
                continue;
            }

            const { baseType, duplicateSource } = typeInfo;

            // 4. Mapflag declaration (3 or 4 columns): <map><TAB>mapflag<TAB><flag>[<TAB><args>]
            if (baseType === "mapflag") {
                if (!w1 || w1 === "-" || w1.includes(",") || w1.includes(" ") || !RE_MAP_NAME.test(w1)) {
                    annotations.push({
                        row,
                        column: 0,
                        text: `rAthena Error: Invalid map name '${w1}' for 'mapflag'. Expected: <map><TAB>mapflag<TAB><flag>[<TAB><args>].`,
                        type: "error"
                    });
                }
                if (!w3) {
                    annotations.push({
                        row,
                        column: 0,
                        text: "rAthena Error: Missing mapflag name (column 3). Expected: <map><TAB>mapflag<TAB><flag>.",
                        type: "error"
                    });
                } else if (w3.includes(" ")) {
                    annotations.push({
                        row,
                        column: 0,
                        text: `rAthena Error: Spaces are not allowed in mapflag name '${w3}'. Use a literal TAB before mapflag arguments.`,
                        type: "error"
                    });
                }
                continue;
            }

            // All other top-level declarations require 4 TAB-separated columns (3 TABs)
            if (cols.length < 4) {
                annotations.push({
                    row,
                    column: 0,
                    text: `rAthena Error: '${baseType}' header requires 3 literal TAB separators (found ${cols.length - 1}). Expected: <location><TAB>${w2}<TAB><name><TAB><data>`,
                    type: "error"
                });
                if (baseType === "script") {
                    syncScriptBracesFromRawLine();
                }
                continue;
            }

            // 5. Route by declaration type
            if (baseType === "script") {
                validateMapXYDirLocation(w1, row, annotations, true, "script");
                validateNpcName(w3, row, annotations, seenNpcNames, "script");
                validateScriptData(w4, row, annotations);
                syncScriptBracesFromRawLine();
            } else if (baseType === "duplicate") {
                const isFloating = w1 === "-";
                validateMapXYDirLocation(w1, row, annotations, true, "duplicate");
                const nameInfo = validateNpcName(w3, row, annotations, seenNpcNames, "duplicate");
                validateDuplicateData(duplicateSource, isFloating, w4, nameInfo, row, annotations, pendingDuplicateChecks);
                syncScriptBracesFromRawLine();
            } else if (SHOP_TYPES.has(baseType)) {
                validateMapXYDirLocation(w1, row, annotations, true, baseType);
                validateNpcName(w3, row, annotations, seenNpcNames, baseType);
                validateShopData(baseType, w4, row, annotations);
                syncScriptBracesFromRawLine();
            } else if (baseType === "barter") {
                validateMapXYDirLocation(w1, row, annotations, true, "barter");
                validateNpcName(w3, row, annotations, seenNpcNames, "barter");
                const barterData = w4.trim();
                if (!barterData || /\s/.test(barterData) || !isValidSprite(barterData)) {
                    annotations.push({
                        row,
                        column: 0,
                        text: `rAthena Error: Invalid sprite ID '${barterData}' in 'barter' NPC. Expected: <location><TAB>barter<TAB><name><TAB><sprite>.`,
                        type: "error"
                    });
                }
                syncScriptBracesFromRawLine();
            } else if (baseType === "warp" || baseType === "warp2") {
                validateMapXYDirLocation(w1, row, annotations, false, baseType);
                validateNpcName(w3, row, annotations, seenNpcNames, baseType);
                validateWarpData(baseType, w4, row, annotations);
                syncScriptBracesFromRawLine();
            } else if (baseType === "monster" || baseType === "boss_monster") {
                validateMonsterLocation(w1, row, annotations, baseType);
                validateMonsterData(baseType, w3, w4, row, annotations);
                syncScriptBracesFromRawLine();
            }
        }

        // Cross-check duplicates whose source NPC is defined in the same file
        for (const dup of pendingDuplicateChecks) {
            const source = seenNpcNames.get(dup.sourceLabel.toLowerCase());
            if (!source) continue; // Source may live in another script file — never false-positive!

            if (source.kind === "warp" || source.kind === "warp2") {
                if (dup.argCount !== 2) {
                    annotations.push({
                        row: dup.row,
                        column: 0,
                        text: `rAthena Warning: 'duplicate(${dup.sourceLabel})' targets a '${source.kind}' (line ${source.row + 1}), which expects '<spanX>,<spanY>' in column 4.`,
                        type: "warning"
                    });
                }
            } else if (SHOP_TYPES.has(source.kind) || source.kind === "barter") {
                if (dup.argCount !== 1) {
                    annotations.push({
                        row: dup.row,
                        column: 0,
                        text: `rAthena Warning: 'duplicate(${dup.sourceLabel})' targets a '${source.kind}' (line ${source.row + 1}), which expects a single '<sprite>' in column 4.`,
                        type: "warning"
                    });
                }
            } else if (source.kind === "script") {
                if (dup.argCount === 2) {
                    annotations.push({
                        row: dup.row,
                        column: 0,
                        text: `rAthena Warning: 'duplicate(${dup.sourceLabel})' targets a 'script' NPC (line ${source.row + 1}), which expects '<sprite>' or '<sprite>,<triggerX>,<triggerY>' (not 2 warp-span arguments).`,
                        type: "warning"
                    });
                }
            }
        }

        // Check for unclosed block comment or script block at EOF
        if (state.inBlockComment) {
            annotations.push({
                row: state.blockCommentStartRow >= 0 ? state.blockCommentStartRow : Math.max(0, lines.length - 1),
                column: 0,
                text: "rAthena Error: Unclosed block comment '/*'.",
                type: "error"
            });
        }

        if (state.braceDepth > 0) {
            const startRow = state.openBlockStartRow >= 0 ? state.openBlockStartRow : Math.max(0, lines.length - 1);
            annotations.push({
                row: startRow,
                column: 0,
                text: `rAthena Error: Unclosed script block — missing closing '}' for '{' opened on line ${startRow + 1}.`,
                type: "error"
            });
        }

        return annotations;
    }

    function runRathenaLinter(editor, explicitFileName) {
        if (!editor) return;
        const session = editor.getSession();
        if (!session) return;

        // Strictly restrict the rAthena linter to .txt files only
        const fileName = getEditorFileName(editor, explicitFileName);
        const lowerName = (fileName || "").toLowerCase().trim();
        const isTxtFile = lowerName.endsWith(".txt");

        const mode = session.getMode();
        const modeId = mode ? (mode.$id || mode.id || "") : "";
        const isRathenaMode = !modeId || modeId === "ace/mode/rathena";

        if (!isTxtFile || !isRathenaMode) {
            session.setAnnotations([]);
            return;
        }

        const annotations = lintRathenaScript(session.getValue());
        session.setAnnotations(annotations);
    }

    // Export for use in index.html and external callers
    global.lintRathenaScript = lintRathenaScript;
    global.runRathenaLinter = runRathenaLinter;
})(typeof window !== "undefined" ? window : globalThis);
