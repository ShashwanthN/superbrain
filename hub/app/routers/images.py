from fastapi import APIRouter, Request
from fastapi.responses import FileResponse

from .. import images
from ..errors import not_found

router = APIRouter()


@router.get("/images/{name}")
def show(name: str, request: Request):
    path = images.path_of(request.app.state.settings.image_dir, name)
    if path is None:
        raise not_found()
    return FileResponse(
        path,
        media_type="image/webp",
        headers={
            "Cache-Control": "public, max-age=31536000, immutable",
            "Content-Security-Policy": "default-src 'none'",
        },
    )
