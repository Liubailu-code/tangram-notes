"""Image normalization shared by asset upload and optional VLM analysis."""

from ..processing import normalize_image


def prepare_image(data: bytes) -> tuple[bytes, bytes]:
    """Return a high-quality upload copy and a 1024px analysis copy."""
    high = normalize_image(data)
    from PIL import Image
    import io

    with Image.open(io.BytesIO(high)) as image:
        image.thumbnail((1024, 1024))
        out = io.BytesIO()
        image.convert("RGB").save(out, "JPEG", quality=82)
        return high, out.getvalue()
