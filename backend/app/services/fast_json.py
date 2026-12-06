import json
from typing import Any, Union

try:
    import orjson  # type: ignore
except ImportError:  # pragma: no cover - fallback when orjson is not installed
    orjson = None  # type: ignore


def dumps_bytes(obj: Any) -> bytes:
    """Serializes obj to compact UTF-8 JSON bytes using orjson when available."""
    if orjson is not None:
        return orjson.dumps(obj)
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def dumps_str(obj: Any) -> str:
    """Serializes obj to a compact JSON string."""
    return dumps_bytes(obj).decode("utf-8")


def loads_bytes(data: Union[bytes, bytearray, str]) -> Any:
    """Parses JSON from bytes or string using orjson when available."""
    if orjson is not None:
        return orjson.loads(data)
    if isinstance(data, (bytes, bytearray)):
        return json.loads(data.decode("utf-8"))
    return json.loads(data)
