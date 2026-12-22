#!/usr/bin/env python3
"""
Local HTTPS server for testing ClipBridge over Wi-Fi between iPhone & Samsung Tablet.
(Mobile browsers require HTTPS for 1-tap navigator.clipboard image access.)
"""
import http.server
import os
import socket
import ssl
import subprocess
import sys
from pathlib import Path

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8443
HERE = Path(__file__).resolve().parent
CERT_DIR = HERE / ".cert"
CERT_FILE = CERT_DIR / "cert.pem"
KEY_FILE = CERT_DIR / "key.pem"


def get_lan_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"
    finally:
        s.close()


def ensure_cert(lan_ip: str) -> None:
    CERT_DIR.mkdir(exist_ok=True)
    if CERT_FILE.exists() and KEY_FILE.exists():
        return
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            str(KEY_FILE),
            "-out",
            str(CERT_FILE),
            "-days",
            "365",
            "-subj",
            f"/CN={lan_ip}",
            "-addext",
            f"subjectAltName=IP:{lan_ip},IP:127.0.0.1,DNS:localhost",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def main() -> None:
    os.chdir(HERE)
    lan_ip = get_lan_ip()
    ensure_cert(lan_ip)

    server = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), http.server.SimpleHTTPRequestHandler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(certfile=str(CERT_FILE), keyfile=str(KEY_FILE))
    server.socket = ctx.wrap_socket(server.socket, server_side=True)

    print(f"\nClipBridge HTTPS server running!")
    print(f"  Mac:            https://localhost:{PORT}")
    print(f"  iPhone/Samsung: https://{lan_ip}:{PORT}  (accept the self-signed certificate prompt once)\n")
    server.serve_forever()


if __name__ == "__main__":
    main()
