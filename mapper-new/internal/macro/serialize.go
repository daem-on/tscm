package macro

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"strconv"
	"strings"
	"unicode"

	"github.com/dop251/goja"
)

type macroSerializeError struct {
	msg string
}

func (e *macroSerializeError) Error() string {
	return e.msg
}

// serializeMacroValue converts a Goja runtime value into valid TypeScript source text.
func serializeMacroValue(rt *goja.Runtime, rawCodeSym *goja.Symbol, val goja.Value, seen map[*goja.Object]bool) (string, error) {
	if val == nil || goja.IsUndefined(val) {
		return "undefined", nil
	}
	if goja.IsNull(val) {
		return "null", nil
	}

	if sym, ok := val.(*goja.Symbol); ok {
		keyForFn, ok := goja.AssertFunction(rt.Get("Symbol").ToObject(rt).Get("keyFor"))
		if ok {
			res, err := keyForFn(goja.Undefined(), sym)
			if err == nil && !goja.IsUndefined(res) {
				return fmt.Sprintf("Symbol.for(%s)", jsonStringifyString(res.String())), nil
			}
		}
		return "", &macroSerializeError{msg: "Macro returned a non-global Symbol, which cannot be serialized into TypeScript."}
	}

	if goja.IsBigInt(val) {
		exported := val.Export()
		if bi, ok := exported.(*big.Int); ok && bi != nil {
			return bi.String() + "n", nil
		}
		return val.ToString().String() + "n", nil
	}

	if goja.IsNaN(val) {
		return "NaN", nil
	}
	if goja.IsInfinity(val) {
		if val.ToFloat() < 0 {
			return "-Infinity", nil
		}
		return "Infinity", nil
	}

	// Distinguish primitives from objects before calling ToObject.
	if _, isObj := val.(*goja.Object); !isObj {
		exported := val.Export()
		switch v := exported.(type) {
		case bool:
			if v {
				return "true", nil
			}
			return "false", nil
		case string:
			return jsonStringifyString(v), nil
		case int64:
			return strconv.FormatInt(v, 10), nil
		case float64:
			if v == 0 && math.Signbit(v) {
				return "-0", nil
			}
			return val.ToString().String(), nil
		default:
			return val.ToString().String(), nil
		}
	}

	obj := val.(*goja.Object)

	// Check for raw() / ident() marker symbol.
	if rawVal := obj.GetSymbol(rawCodeSym); rawVal != nil && !goja.IsUndefined(rawVal) {
		if _, isStr := rawVal.Export().(string); isStr {
			return rawVal.String(), nil
		}
	}

	if _, isCallable := goja.AssertFunction(val); isCallable {
		return "", &macroSerializeError{msg: "Macro returned a function, which cannot be serialized into TypeScript (use raw(...) to emit code)."}
	}

	if seen[obj] {
		return "", &macroSerializeError{msg: "Macro returned a circular object reference, which cannot be serialized into TypeScript."}
	}
	seen[obj] = true
	defer delete(seen, obj)

	tag := objectTag(rt, obj)
	switch tag {
	case "[object Array]":
		length := int(obj.Get("length").ToInteger())
		items := make([]string, 0, length)
		for idx := 0; idx < length; idx++ {
			itemStr, err := serializeMacroValue(rt, rawCodeSym, obj.GetIdx(int64(idx)), seen)
			if err != nil {
				return "", err
			}
			items = append(items, itemStr)
		}
		return "[" + strings.Join(items, ", ") + "]", nil

	case "[object Date]":
		getTimeFn, ok := goja.AssertFunction(obj.Get("getTime"))
		if ok {
			tVal, err := getTimeFn(obj)
			if err == nil && goja.IsNaN(tVal) {
				return "new Date(NaN)", nil
			}
		}
		toISOFn, ok := goja.AssertFunction(obj.Get("toISOString"))
		if ok {
			isoVal, err := toISOFn(obj)
			if err == nil {
				return fmt.Sprintf("new Date(%s)", jsonStringifyString(isoVal.String())), nil
			}
		}
		return "new Date(NaN)", nil

	case "[object RegExp]":
		return obj.String(), nil

	case "[object Set]":
		var items []string
		var serErr error
		rt.ForOf(obj, func(cur goja.Value) bool {
			s, err := serializeMacroValue(rt, rawCodeSym, cur, seen)
			if err != nil {
				serErr = err
				return false
			}
			items = append(items, s)
			return true
		})
		if serErr != nil {
			return "", serErr
		}
		return "new Set([" + strings.Join(items, ", ") + "])", nil

	case "[object Map]":
		var entries []string
		var serErr error
		rt.ForOf(obj, func(cur goja.Value) bool {
			pair := cur.ToObject(rt)
			kStr, err := serializeMacroValue(rt, rawCodeSym, pair.GetIdx(0), seen)
			if err != nil {
				serErr = err
				return false
			}
			vStr, err := serializeMacroValue(rt, rawCodeSym, pair.GetIdx(1), seen)
			if err != nil {
				serErr = err
				return false
			}
			entries = append(entries, fmt.Sprintf("[%s, %s]", kStr, vStr))
			return true
		})
		if serErr != nil {
			return "", serErr
		}
		return "new Map([" + strings.Join(entries, ", ") + "])", nil
	}

	keys := obj.Keys()
	if len(keys) == 0 {
		return "{}", nil
	}
	props := make([]string, 0, len(keys))
	for _, key := range keys {
		formattedKey := key
		if !isValidIdentifier(key) {
			formattedKey = jsonStringifyString(key)
		}
		propStr, err := serializeMacroValue(rt, rawCodeSym, obj.Get(key), seen)
		if err != nil {
			return "", err
		}
		props = append(props, fmt.Sprintf("%s: %s", formattedKey, propStr))
	}
	return "{ " + strings.Join(props, ", ") + " }", nil
}

func objectTag(rt *goja.Runtime, obj *goja.Object) string {
	objCtor := rt.Get("Object")
	if objCtor != nil {
		if proto := objCtor.ToObject(rt).Get("prototype"); proto != nil && !goja.IsUndefined(proto) {
			if toStringFn, ok := goja.AssertFunction(proto.ToObject(rt).Get("toString")); ok {
				if res, err := toStringFn(obj); err == nil {
					return res.String()
				}
			}
		}
	}
	return "[object " + obj.ClassName() + "]"
}

func jsonStringifyString(s string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	// json.Encoder appends a trailing newline.
	return strings.TrimSuffix(buf.String(), "\n")
}

func isValidIdentifier(s string) bool {
	if s == "" {
		return false
	}
	for idx, r := range s {
		if idx == 0 {
			if !isIdentifierStartRune(r) {
				return false
			}
		} else if !isIdentifierContinueRune(r) {
			return false
		}
	}
	return true
}

func isIdentifierStartRune(r rune) bool {
	return r == '$' || r == '_' || unicode.IsLetter(r) || unicode.In(r, unicode.Nl)
}

func isIdentifierContinueRune(r rune) bool {
	return isIdentifierStartRune(r) || unicode.IsDigit(r) || unicode.In(r, unicode.Mn, unicode.Mc, unicode.Pc)
}
