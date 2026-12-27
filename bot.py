import json
import os
import time
import urllib.parse
import urllib.request


# Параметры читаются из переменных окружения, чтобы токен не попадал в код.
TOKEN = os.getenv("TELEGRAM_BOT_TOKEN")
WEB_APP_URL = os.getenv("TELEGRAM_WEB_APP_URL")
API = f"https://api.telegram.org/bot{TOKEN}"


def request(method, payload):
    """Выполняет запрос к Telegram Bot API и возвращает разобранный JSON."""
    data = urllib.parse.urlencode(payload).encode()
    req = urllib.request.Request(
        f"{API}/{method}",
        data=data,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    with urllib.request.urlopen(req, timeout=30) as response:
        return json.loads(response.read().decode("utf-8"))


def send_start(chat_id):
    """Отправляет пользователю кнопку открытия веб-приложения."""
    keyboard = {
        "inline_keyboard": [[{
            "text": "Открыть Genshin Primogem Tracker",
            "web_app": {"url": WEB_APP_URL},
        }]]
    }
    request("sendMessage", {
        "chat_id": chat_id,
        "text": "Открыть Mini App:",
        "reply_markup": json.dumps(keyboard, ensure_ascii=False),
    })


def main():
    # Без обязательных параметров бот не сможет обратиться к API или открыть Mini App.
    if not TOKEN:
        raise SystemExit("Укажите TELEGRAM_BOT_TOKEN")
    if not WEB_APP_URL:
        raise SystemExit("Укажите TELEGRAM_WEB_APP_URL")
    offset = 0
    while True:
        # Смещение пропускает уже обработанные обновления.
        result = request("getUpdates", {"offset": offset, "timeout": 30})
        for update in result.get("result", []):
            offset = update["update_id"] + 1
            message = update.get("message") or {}
            text = message.get("text")
            chat = message.get("chat") or {}
            if text == "/start" and chat.get("id"):
                send_start(chat["id"])
        time.sleep(0.2)


if __name__ == "__main__":
    main()
