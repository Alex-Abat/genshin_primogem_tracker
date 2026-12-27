import os
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# Каталог проекта используется как корень статического сайта.
ROOT = Path(__file__).resolve().parent

class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        # Отдаем файлы именно из каталога проекта, а не из рабочей папки процесса.
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self):
        # Запрещаем браузеру интерпретировать ответы как другие MIME-типы.
        self.send_header("X-Content-Type-Options", "nosniff")
        super().end_headers()

if __name__ == "__main__":
    # Порт настраивается через переменную окружения PORT.
    port = int(os.getenv("PORT", "8080"))
    # В контейнере сервер должен слушать все сетевые интерфейсы.
    server = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"Genshin Primogem Tracker: http://0.0.0.0:{port}")
    server.serve_forever()
