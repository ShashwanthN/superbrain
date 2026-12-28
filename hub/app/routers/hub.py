from fastapi import APIRouter, Request

router = APIRouter()


@router.get("/hub")
def about(request: Request):
    settings = request.app.state.settings
    return {"name": settings.hub_name, "api_version": 1, "signup": settings.signup}
