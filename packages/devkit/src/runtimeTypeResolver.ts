import { SymbolFlags } from 'typescript-7-api/sync';
import { SyntaxKind, type TypeNode } from 'typescript-7-api/ast';
import {
  isEnumDeclaration,
  isIdentifier,
  isImportDeclaration,
  isIndexSignatureDeclaration,
  isInterfaceDeclaration,
  isLiteralTypeNode,
  isNamedImports,
  isPropertySignatureDeclaration,
  isStringLiteral,
  isTypeAliasDeclaration,
  isTypeLiteralNode,
  isTypeReferenceNode,
  isUnionTypeNode,
} from 'typescript-7-api/ast/is';
import { expandType } from './typeMap/tsProgram';
import { clearWithProgram, getServerProgram, parseSourceText } from './typeMap/tsApi';

type ResolveResult =
  | { status: 'success'; typeText: string }
  | { status: 'error'; message: string };

interface ObjectField {
  key: string;
  optional: boolean;
  type: string;
}

interface ObjectIndexSignature {
  keyName: string;
  keyType: string;
  type: string;
}

interface ResolveState {
  stack: Set<string>;
}

const MAX_DEPTH = 20;
const unresolvedPrefix = '__RUNTIME_UNRESOLVED__::';

const PRIMITIVE_TYPES = new Set([
  'string', 'number', 'boolean', 'true', 'false', 'null', 'undefined', 'any', 'unknown', 'void', 'never',
]);

// These types are structurally opaque — return them as-is without expansion.
const SKIP_EXPANSION = new Set([
  'Date', 'Promise', 'Array', 'Record', 'Partial', 'Required', 'Pick', 'Omit',
  'Function', 'Map', 'Set', 'Buffer', 'Uint8Array', 'Object', 'WeakMap', 'WeakSet',
]);

const toUnresolved = (message: string): string => `${unresolvedPrefix}${message}`;
export const isUnresolvedTypeMarker = (value: string): boolean => value.startsWith(unresolvedPrefix);
export const getUnresolvedTypeMessage = (value: string): string => value.slice(unresolvedPrefix.length).trim();

const resolvedTypeCache = new Map<string, ResolveResult>();

export const clearRuntimeTypeResolverCache = () => {
  resolvedTypeCache.clear();
};

clearWithProgram(resolvedTypeCache);

// ─── string helpers ───────────────────────────────────────────────────────────

const splitTopLevel = (value: string, splitter: '|' | '&' | ','): string[] => {
  const items: string[] = [];
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let depthAngle = 0;
  let quote: "'" | '"' | '`' | null = null;
  let token = '';

  for (const char of value) {
    //? Inside a string-literal type (`'a|b'`, `"x,y"`) the splitter + brackets
    //? must be ignored — otherwise `'a|b' | number` mis-splits into 3 parts.
    if (quote !== null) {
      if (char === quote) quote = null;
      token += char;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      token += char;
      continue;
    }

    if (char === '(') depthParen += 1;
    if (char === ')') depthParen -= 1;
    if (char === '{') depthBrace += 1;
    if (char === '}') depthBrace -= 1;
    if (char === '[') depthBracket += 1;
    if (char === ']') depthBracket -= 1;
    if (char === '<') depthAngle += 1;
    //? Clamp at 0: a function type's `=>` (and `>=`) contributes a `>` with no
    //? matching `<`, which would otherwise drive depthAngle negative and stop
    //? later top-level splits from ever firing.
    if (char === '>') depthAngle = Math.max(0, depthAngle - 1);

    if (
      char === splitter
      && depthParen === 0
      && depthBrace === 0
      && depthBracket === 0
      && depthAngle === 0
    ) {
      if (token.trim()) items.push(token.trim());
      token = '';
      continue;
    }

    token += char;
  }

  if (token.trim()) items.push(token.trim());
  return items;
};

// Parses a type-expression string into a `TypeNode` by wrapping it in a
// synthetic `type __X = <expr>;` alias and inspecting the parsed declaration.
// Returns `null` when the input does not parse as a type alias.
const parseTypeNode = (typeText: string): TypeNode | null => {
  const synthetic = `type __RT = ${typeText};`;
  const source = parseSourceText('__runtime_type.ts', synthetic);
  const statement = source.statements[0];
  if (!statement || !isTypeAliasDeclaration(statement)) return null;
  return statement.type;
};

const parseObjectFields = (typeText: string): { fields: ObjectField[]; indexSignatures: ObjectIndexSignature[] } => {
  const clean = typeText.trim();
  if (!clean.startsWith('{') || !clean.endsWith('}')) {
    return { fields: [], indexSignatures: [] };
  }

  const typeNode = parseTypeNode(clean);
  if (!typeNode || !isTypeLiteralNode(typeNode)) {
    return { fields: [], indexSignatures: [] };
  }

  const fields: ObjectField[] = [];
  const indexSignatures: ObjectIndexSignature[] = [];

  for (const member of typeNode.members) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- TS 7.1 declares PropertySignature.type required, but it is undefined for `{ a; }`
    if (isPropertySignatureDeclaration(member) && member.type) {
      let key: string | null = null;
      if (isIdentifier(member.name)) {
        key = member.name.text;
      } else if (isStringLiteral(member.name)) {
        key = member.name.text;
      }
      if (key === null) continue;

      fields.push({
        key,
        optional: member.postfixToken?.kind === SyntaxKind.QuestionToken,
        type: member.type.getText().trim(),
      });
      continue;
    }

    if (isIndexSignatureDeclaration(member)) {
      const param = member.parameters[0];
      if (!param || !isIdentifier(param.name) || !param.type) continue;
      indexSignatures.push({
        keyName: param.name.text,
        keyType: param.type.getText().trim(),
        type: member.type.getText().trim(),
      });
    }
  }

  return { fields, indexSignatures };
};

const serializeObjectFields = ({
  fields,
  indexSignatures,
}: {
  fields: ObjectField[];
  indexSignatures: ObjectIndexSignature[];
}): string => {
  const segments: string[] = [];

  for (const field of fields) {
    segments.push(`${field.key}${field.optional ? '?' : ''}: ${field.type}`);
  }

  for (const indexSignature of indexSignatures) {
    segments.push(`[${indexSignature.keyName}: ${indexSignature.keyType}]: ${indexSignature.type}`);
  }

  if (segments.length === 0) return '{ }';
  return `{ ${segments.join('; ')} }`;
};

const extractStringLiteralKey = (node: TypeNode): string | null => {
  if (!isLiteralTypeNode(node)) return null;
  const literal = node.literal;
  if (!isStringLiteral(literal)) return null;
  return literal.text;
};

const parseLiteralUnionKeys = (value: string): string[] | null => {
  const trimmed = value.trim();
  if (!trimmed) return null;

  const typeNode = parseTypeNode(trimmed);
  if (!typeNode) return null;

  if (isUnionTypeNode(typeNode)) {
    const keys: string[] = [];
    for (const member of typeNode.types) {
      const key = extractStringLiteralKey(member);
      if (key === null) return null;
      keys.push(key);
    }
    return keys.length > 0 ? keys : null;
  }

  const singleKey = extractStringLiteralKey(typeNode);
  return singleKey === null ? null : [singleKey];
};

// ─── TypeChecker-based identifier resolution ──────────────────────────────────

// Resolves a named type identifier to its expanded inline type string using
// the TypeScript compiler API, following imports across files automatically.
const resolveIdentifier = (identifier: string, filePath: string): string => {
  if (PRIMITIVE_TYPES.has(identifier.toLowerCase())) return identifier.toLowerCase();
  if (SKIP_EXPANSION.has(identifier)) return identifier;

  try {
    const { program, checker } = getServerProgram();
    const sourceFile = program.getSourceFile(filePath);
    if (!sourceFile) return toUnresolved(`unresolved type ${identifier}`);

    for (const stmt of sourceFile.statements) {
      // Local interface / type alias / enum
      if (
        (isInterfaceDeclaration(stmt) || isTypeAliasDeclaration(stmt) || isEnumDeclaration(stmt))
        && stmt.name.text === identifier
      ) {
        const symbol = checker.getSymbolAtLocation(stmt.name);
        if (symbol) {
          return expandType(checker.getDeclaredTypeOfSymbol(symbol), checker);
        }
      }

      // Import declarations — follow the alias to the original symbol
      if (isImportDeclaration(stmt) && stmt.importClause) {
        const { namedBindings, name: defaultName } = stmt.importClause;

        if (namedBindings && isNamedImports(namedBindings)) {
          for (const specifier of namedBindings.elements) {
            if (specifier.name.text === identifier) {
              const symbol = checker.getSymbolAtLocation(specifier.name);
              if (symbol) {
                const target = symbol.flags & SymbolFlags.Alias
                  ? checker.getAliasedSymbol(symbol)
                  : symbol;
                return expandType(checker.getDeclaredTypeOfSymbol(target), checker);
              }
            }
          }
        }

        if (defaultName?.text === identifier) {
          const symbol = checker.getSymbolAtLocation(defaultName);
          if (symbol) {
            const target = symbol.flags & SymbolFlags.Alias
              ? checker.getAliasedSymbol(symbol)
              : symbol;
            return expandType(checker.getDeclaredTypeOfSymbol(target), checker);
          }
        }
      }
    }

    return toUnresolved(`unresolved type ${identifier}`);
  } catch {
    return toUnresolved(`unresolved type ${identifier}`);
  }
};

// ─── utility type application ─────────────────────────────────────────────────

const applyUtilityType = ({
  utilityName,
  utilityArgs,
  filePath,
  depth,
  state,
}: {
  utilityName: string;
  utilityArgs: string[];
  filePath: string;
  depth: number;
  state: ResolveState;
}): string => {
  if (utilityName === 'Partial' || utilityName === 'Required') {
    const arg0 = utilityArgs[0];
    if (utilityArgs.length !== 1 || arg0 === undefined) return toUnresolved(`unresolved utility ${utilityName}<...>`);
    const target = resolveExpression(arg0, filePath, depth + 1, state);
    if (isUnresolvedTypeMarker(target)) return target;
    const parsed = parseObjectFields(target);
    const fields = parsed.fields;
    if (fields.length === 0) return toUnresolved(`unresolved utility ${utilityName}<${arg0}>`);
    return serializeObjectFields({
      fields: fields.map((f) => ({ ...f, optional: utilityName === 'Partial' })),
      indexSignatures: parsed.indexSignatures,
    });
  }

  if (utilityName === 'Pick' || utilityName === 'Omit') {
    const arg0 = utilityArgs[0];
    const arg1 = utilityArgs[1];
    if (utilityArgs.length !== 2 || arg0 === undefined || arg1 === undefined) return toUnresolved(`unresolved utility ${utilityName}<...>`);
    const target = resolveExpression(arg0, filePath, depth + 1, state);
    if (isUnresolvedTypeMarker(target)) return target;
    const keys = parseLiteralUnionKeys(arg1);
    if (!keys) return toUnresolved(`unresolved utility ${utilityName}<${utilityArgs.join(', ')}>`);
    const parsed = parseObjectFields(target);
    const fields = parsed.fields;
    if (fields.length === 0) return toUnresolved(`unresolved utility ${utilityName}<${utilityArgs.join(', ')}>`);
    const keySet = new Set(keys);
    const filtered = fields.filter((f) => (utilityName === 'Pick' ? keySet.has(f.key) : !keySet.has(f.key)));
    return serializeObjectFields({ fields: filtered, indexSignatures: parsed.indexSignatures });
  }

  if (utilityName === 'Record') {
    const arg0 = utilityArgs[0];
    const arg1 = utilityArgs[1];
    if (utilityArgs.length !== 2 || arg0 === undefined || arg1 === undefined) return toUnresolved('unresolved utility Record<...>');
    const resolvedKey = resolveExpression(arg0, filePath, depth + 1, state);
    const resolvedValue = resolveExpression(arg1, filePath, depth + 1, state);
    if (isUnresolvedTypeMarker(resolvedKey)) return resolvedKey;
    if (isUnresolvedTypeMarker(resolvedValue)) return resolvedValue;
    const keys = parseLiteralUnionKeys(resolvedKey);
    if (!keys) return `Record<${resolvedKey}, ${resolvedValue}>`;
    return serializeObjectFields({
      fields: keys.map((key) => ({ key, optional: false, type: resolvedValue })),
      indexSignatures: [],
    });
  }

  return toUnresolved(`unresolved utility ${utilityName}<${utilityArgs.join(', ')}>`);
};

// ─── expression resolver ──────────────────────────────────────────────────────

const resolveExpression = (typeText: string, filePath: string, depth: number, state: ResolveState): string => {
  const type = typeText.trim();
  if (!type) return type;

  const visitKey = `${filePath}::${type}`;
  if (state.stack.has(visitKey)) return toUnresolved(`cyclic type reference ${type}`);
  if (depth > MAX_DEPTH) return toUnresolved(`resolution depth exceeded for ${type}`);

  state.stack.add(visitKey);

  let result: string;

  if (isUnresolvedTypeMarker(type)) {
    result = type;
  } else if (type.startsWith('(') && type.endsWith(')')) {
    const inner = resolveExpression(type.slice(1, -1), filePath, depth + 1, state);
    result = isUnresolvedTypeMarker(inner) ? inner : `(${inner})`;
  } else {
    const unionParts = splitTopLevel(type, '|');
    if (unionParts.length > 1) {
      const resolved = unionParts.map((p) => resolveExpression(p, filePath, depth + 1, state));
      const unresolved = resolved.find((item) => isUnresolvedTypeMarker(item));
      result = unresolved ?? resolved.join(' | ');
    } else {
      const intersectionParts = splitTopLevel(type, '&');
      if (intersectionParts.length > 1) {
        const resolved = intersectionParts.map((p) => resolveExpression(p, filePath, depth + 1, state));
        const unresolved = resolved.find((item) => isUnresolvedTypeMarker(item));
        result = unresolved ?? resolved.join(' & ');
      } else if (type.endsWith('[]')) {
        const inner = resolveExpression(type.slice(0, -2), filePath, depth + 1, state);
        result = isUnresolvedTypeMarker(inner) ? inner : `${inner}[]`;
      } else if (type.startsWith('{') && type.endsWith('}')) {
        const parsed = parseObjectFields(type);
        const fields = parsed.fields;
        const indexSignatures = parsed.indexSignatures;
        const resolvedFields: ObjectField[] = [];
        const resolvedIndexSignatures: ObjectIndexSignature[] = [];
        let hadError: string | undefined;

        if (fields.length === 0 && indexSignatures.length === 0) {
          result = type;
          state.stack.delete(visitKey);
          return result;
        }

        for (const field of fields) {
          const resolvedType = resolveExpression(field.type, filePath, depth + 1, state);
          if (isUnresolvedTypeMarker(resolvedType)) { hadError = resolvedType; break; }
          resolvedFields.push({ ...field, type: resolvedType });
        }

        for (const indexSignature of indexSignatures) {
          const resolvedKeyType = resolveExpression(indexSignature.keyType, filePath, depth + 1, state);
          if (isUnresolvedTypeMarker(resolvedKeyType)) { hadError = resolvedKeyType; break; }

          const resolvedValueType = resolveExpression(indexSignature.type, filePath, depth + 1, state);
          if (isUnresolvedTypeMarker(resolvedValueType)) { hadError = resolvedValueType; break; }

          resolvedIndexSignatures.push({
            ...indexSignature,
            keyType: resolvedKeyType,
            type: resolvedValueType,
          });
        }

        result = hadError ?? serializeObjectFields({
          fields: resolvedFields,
          indexSignatures: resolvedIndexSignatures,
        });
      } else {
        const typeNode = parseTypeNode(type);
        const referenceInfo = typeNode && isTypeReferenceNode(typeNode) && isIdentifier(typeNode.typeName)
          ? { name: typeNode.typeName.text, args: typeNode.typeArguments }
          : null;

        if (referenceInfo?.args && referenceInfo.args.length > 0) {
          const { name: genericName, args: argNodes } = referenceInfo;
          const args = argNodes.map((arg) => arg.getText().trim());
          const firstArg = args[0];

          if (genericName === 'Array' && args.length === 1 && firstArg !== undefined) {
            const inner = resolveExpression(firstArg, filePath, depth + 1, state);
            result = isUnresolvedTypeMarker(inner) ? inner : `${inner}[]`;
          } else if (['Partial', 'Required', 'Pick', 'Omit', 'Record'].includes(genericName)) {
            result = applyUtilityType({ utilityName: genericName, utilityArgs: args, filePath, depth, state });
          } else {
            const resolvedArgs = args.map((a) => resolveExpression(a, filePath, depth + 1, state));
            const unresolved = resolvedArgs.find((item) => isUnresolvedTypeMarker(item));
            result = unresolved ?? `${genericName}<${resolvedArgs.join(', ')}>`;
          }
        } else if (referenceInfo && (!referenceInfo.args || referenceInfo.args.length === 0)) {
          result = resolveIdentifier(referenceInfo.name, filePath);
        } else {
          result = type;
        }
      }
    }
  }

  state.stack.delete(visitKey);
  return result;
};

// ─── public API ───────────────────────────────────────────────────────────────

export const resolveRuntimeTypeText = ({
  typeText,
  filePath,
}: {
  typeText: string;
  filePath?: string;
}): ResolveResult => {
  const cleanType = typeText.trim();
  if (!cleanType || !filePath) {
    return { status: 'success', typeText: cleanType };
  }

  const cacheKey = `${filePath}::${cleanType}`;
  const cached = resolvedTypeCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const resolved = resolveExpression(cleanType, filePath, 0, { stack: new Set() });
  const result: ResolveResult = isUnresolvedTypeMarker(resolved)
    ? { status: 'error', message: getUnresolvedTypeMessage(resolved) }
    : { status: 'success', typeText: resolved };

  resolvedTypeCache.set(cacheKey, result);
  return result;
};
