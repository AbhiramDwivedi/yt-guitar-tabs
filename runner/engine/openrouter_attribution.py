"""Identify the app consistently across the OpenRouter APIs it uses."""


def openrouter_headers(api_key):
    return {
        "Authorization": "Bearer " + api_key,
        "HTTP-Referer": "https://youtubetoguitartabs.com",
        "X-OpenRouter-Title": "YouTube to Guitar Tabs",
    }
