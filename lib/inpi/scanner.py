#!/usr/bin/env python3
"""
INPI RPI Scanner for ATRIUM Sidesystem
Adapted from the PAINEL-INPI public project.
Scans Seção V - Marcas of the Brazilian INPI RPI publication for monitored lawyers/attorneys.
"""
from __future__ import annotations

import argparse
import hashlib
import html
import ipaddress
import json
import os
import re
import shutil
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET


BASE_RPI_URL = "https://revistas.inpi.gov.br/rpi/"
ALLOWED_INPI_HOSTS = frozenset({"revistas.inpi.gov.br"})
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36"
SECTION = "Secao V - Marcas"
MAX_HTTP_TEXT_BYTES = 10 * 1024 * 1024
MAX_ZIP_DOWNLOAD_BYTES = 250 * 1024 * 1024
MAX_ZIP_XML_BYTES = 512 * 1024 * 1024


def validate_inpi_url(url: str) -> str:
    raw = str(url or "").strip()
    if not raw:
        raise RuntimeError("URL vazia nao permitida para o INPI")
    parsed = urllib.parse.urlsplit(raw)
    scheme = (parsed.scheme or "").lower()
    if scheme != "https":
        raise RuntimeError(f"Esquema de URL nao permitido para o INPI: {scheme or 'vazio'}")
    if parsed.username is not None or parsed.password is not None:
        raise RuntimeError("Credenciais embutidas na URL do INPI nao sao permitidas")
    host = (parsed.hostname or "").rstrip(".").lower()
    if not host or host == "localhost":
        raise RuntimeError(f"Host nao permitido para o INPI: {host or 'vazio'}")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        raise RuntimeError(f"Endereco IP direto nao permitido para o INPI: {host}")
    if host not in ALLOWED_INPI_HOSTS:
        raise RuntimeError(f"Host fora da lista oficial do INPI: {host}")
    try:
        port = parsed.port
    except ValueError as err:
        raise RuntimeError(f"Porta invalida na URL do INPI: {err}") from err
    if port not in (None, 443):
        raise RuntimeError(f"Porta nao permitida para o INPI: {port}")
    return raw


class _SafeInpiRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Any:
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        validate_inpi_url(resolved)
        return super().redirect_request(req, fp, code, msg, headers, resolved)


def _build_inpi_opener() -> urllib.request.OpenerDirector:
    opener = urllib.request.OpenerDirector()
    opener.add_handler(urllib.request.HTTPSHandler())
    opener.add_handler(_SafeInpiRedirectHandler())
    opener.add_handler(urllib.request.HTTPErrorProcessor())
    opener.add_handler(urllib.request.HTTPDefaultErrorHandler())
    return opener


_INPI_OPENER = _build_inpi_opener()


def _open_inpi_url(request: urllib.request.Request, timeout: int) -> Any:
    validate_inpi_url(request.full_url)
    return _INPI_OPENER.open(request, timeout=timeout)


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def read_json(path: Path, fallback: Any) -> Any:
    if not path.exists():
        return fallback
    try:
        with path.open("r", encoding="utf-8") as handle:
            return json.load(handle)
    except Exception:
        return fallback


def ensure_private_dir(dir_path: Path) -> None:
    dir_path.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name == "posix":
        try:
            os.chmod(dir_path, 0o700)
        except OSError:
            pass


def write_json(path: Path, payload: Any) -> None:
    ensure_private_dir(path.parent)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=str(path.parent),
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            tmp_path = Path(handle.name)
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
        if os.name == "posix":
            try:
                os.chmod(tmp_path, 0o600)
            except OSError:
                pass
        os.replace(tmp_path, path)
        if os.name == "posix":
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
    except Exception:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


def clean(value: Any) -> str:
    text = html.unescape(str(value or ""))
    return re.sub(r"\s+", " ", text).strip()


def normalize(value: Any) -> str:
    text = unicodedata.normalize("NFD", clean(value))
    text = "".join(char for char in text if unicodedata.category(char) != "Mn")
    return re.sub(r"\s+", " ", text.upper()).strip()


def compact(value: Any) -> str:
    return re.sub(r"[^A-Z0-9]", "", normalize(value))


def truncate(value: str, limit: int = 650) -> str:
    value = clean(value)
    if len(value) <= limit:
        return value
    return value[: limit - 1].rstrip() + "…"


def _read_limited(response: Any, max_bytes: int, label: str = "resposta HTTP") -> bytes:
    declared = response.headers.get("Content-Length") if getattr(response, "headers", None) else None
    if declared is not None:
        try:
            if int(declared) > max_bytes:
                raise RuntimeError(f"Tamanho da {label} excedeu o limite permitido ({max_bytes} bytes)")
        except ValueError:
            pass
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = response.read(65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise RuntimeError(f"Tamanho da {label} excedeu o limite permitido ({max_bytes} bytes)")
        chunks.append(chunk)
    return b"".join(chunks)


def fetch_text(url: str, max_bytes: int = MAX_HTTP_TEXT_BYTES) -> str:
    validate_inpi_url(url)
    request = urllib.request.Request(
        url,
        headers={"User-Agent": USER_AGENT, "Accept": "text/html,application/xhtml+xml,*/*"}
    )
    with _open_inpi_url(request, timeout=90) as response:
        raw = _read_limited(response, max_bytes, "pagina HTML do INPI")
    return raw.decode("utf-8", errors="replace")


def fetch_json_post(url: str, payload: dict[str, str], max_bytes: int = MAX_HTTP_TEXT_BYTES) -> Any:
    validate_inpi_url(url)
    encoded = urllib.parse.urlencode(payload).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=encoded,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/json,*/*",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        },
    )
    with _open_inpi_url(request, timeout=90) as response:
        raw = _read_limited(response, max_bytes, "resposta JSON do INPI")
    return json.loads(raw.decode("utf-8", errors="replace"))


def download_file(url: str, destination: Path, retries: int = 5, pause: float = 3.0, max_bytes: int = MAX_ZIP_DOWNLOAD_BYTES) -> None:
    validate_inpi_url(url)
    ensure_private_dir(destination.parent)
    last_error: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            request = urllib.request.Request(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Accept": "application/zip,application/octet-stream,*/*",
                    "Referer": BASE_RPI_URL,
                },
            )
            parsed_expected_length: int | None = None
            with _open_inpi_url(request, timeout=180) as response, destination.open("wb") as handle:
                expected_length = response.headers.get("Content-Length")
                if expected_length is not None:
                    try:
                        parsed_value = int(expected_length)
                        if parsed_value > max_bytes:
                            raise RuntimeError(f"ZIP do INPI excedeu o limite permitido ({max_bytes} bytes)")
                        if parsed_value >= 0:
                            parsed_expected_length = parsed_value
                    except ValueError:
                        parsed_expected_length = None
                downloaded = 0
                while True:
                    chunk = response.read(65536)
                    if not chunk:
                        break
                    downloaded += len(chunk)
                    if downloaded > max_bytes:
                        raise RuntimeError(f"ZIP do INPI excedeu o limite permitido ({max_bytes} bytes)")
                    handle.write(chunk)

            signature = destination.read_bytes()[:4]
            if not signature.startswith(b"PK"):
                preview = destination.read_bytes()[:160].decode("utf-8", errors="replace")
                raise RuntimeError(f"resposta inesperada do INPI no lugar do ZIP: {preview[:120]}")
            if parsed_expected_length is not None and destination.stat().st_size != parsed_expected_length:
                raise RuntimeError(
                    f"download incompleto do ZIP: {destination.stat().st_size} de {parsed_expected_length} bytes"
                )
            if not zipfile.is_zipfile(destination):
                raise RuntimeError(f"ZIP invalido ou incompleto ({destination.stat().st_size} bytes)")
            return
        except (urllib.error.URLError, RuntimeError, zipfile.BadZipFile) as error:
            last_error = error
            if destination.exists():
                destination.unlink(missing_ok=True)
            if attempt < retries:
                time.sleep(pause * attempt)
    if last_error:
        raise last_error


def parse_revistas(page_html: str) -> list[dict[str, str]]:
    row_pattern = re.compile(
        r"<tr[^>]*>\s*<td>\s*(?P<number>\d{4})\s*</td>\s*<td>\s*(?P<date>\d{4}-\d{2}-\d{2})\s*</td>(?P<body>.*?)</tr>",
        re.IGNORECASE | re.DOTALL,
    )
    revistas: list[dict[str, str]] = []

    for row in row_pattern.finditer(page_html):
        number = row.group("number")
        body = row.group("body")
        pdf_match = re.search(r"https://revistas\.inpi\.gov\.br/pdf/Marcas" + re.escape(number) + r"\.pdf", body)
        xml_match = re.search(r"https://revistas\.inpi\.gov\.br/txt/RM" + re.escape(number) + r"\.zip", body)
        if not xml_match:
            continue
        revistas.append(
            {
                "numero": number,
                "data": row.group("date"),
                "pdfUrl": pdf_match.group(0) if pdf_match else f"https://revistas.inpi.gov.br/pdf/Marcas{number}.pdf",
                "xmlUrl": xml_match.group(0),
            }
        )

    return sorted(revistas, key=lambda item: int(item["numero"]), reverse=True)


def inpi_date_to_iso(value: str) -> str:
    value = clean(value)
    if not value:
        return ""
    if re.match(r"^\d{2}/\d{2}/\d{4}$", value):
        try:
            return datetime.strptime(value, "%d/%m/%Y").strftime("%Y-%m-%d")
        except ValueError:
            return ""
    if re.match(r"^\d{4}-\d{2}-\d{2}$", value):
        try:
            return datetime.strptime(value, "%Y-%m-%d").strftime("%Y-%m-%d")
        except ValueError:
            return ""
    return value


def fetch_revista_by_number(number: int) -> dict[str, str] | None:
    try:
        result = fetch_json_post(
            "https://revistas.inpi.gov.br/rpi/busca",
            {
                "revista.numero": str(number),
                "revista.tipoRevista.id": "5",
            },
        )
        if not result:
            return None
        item = result[0]
        xml_name = item.get("nomeArquivoEscritorio") or f"RM{number}.zip"
        pdf_name = item.get("nomeArquivo") or f"Marcas{number}.pdf"
        return {
            "numero": str(item.get("numero") or number),
            "data": inpi_date_to_iso(item.get("dataPublicacao", "")),
            "pdfUrl": f"https://revistas.inpi.gov.br/pdf/{pdf_name}",
            "xmlUrl": f"https://revistas.inpi.gov.br/txt/{xml_name}",
        }
    except Exception:
        return None


def complete_revistas(available: list[dict[str, str]], limit: int) -> list[dict[str, str]]:
    selected = available[:limit]
    seen = {item["numero"] for item in selected}
    if not selected:
        return selected

    next_number = int(selected[-1]["numero"]) - 1
    while len(selected) < limit and next_number >= 2404:
        try:
            extra = fetch_revista_by_number(next_number)
            if extra and extra["numero"] not in seen:
                selected.append(extra)
                seen.add(extra["numero"])
        except Exception:
            pass
        next_number -= 1
        time.sleep(0.5)
    return selected


def load_monitors_from_raw(raw_list: list[dict[str, Any]]) -> list[dict[str, Any]]:
    monitors = []
    for monitor in raw_list:
        terms = []
        for term in [monitor.get("label"), monitor.get("oab"), *monitor.get("terms", [])]:
            term = clean(term)
            if term and term not in terms:
                terms.append(term)
        monitors.append(
            {
                **monitor,
                "termsPrepared": [
                    {
                        "label": term,
                        "normalized": normalize(term),
                        "compact": compact(term),
                    }
                    for term in terms
                ],
            }
        )
    return monitors


def tag_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1] if "}" in tag else tag


def iter_children(element: ET.Element, name: str) -> list[ET.Element]:
    return [child for child in list(element) if tag_name(child.tag) == name]


def first_child(element: ET.Element, name: str) -> ET.Element | None:
    for child in list(element):
        if tag_name(child.tag) == name:
            return child
    return None


def descendants(element: ET.Element, name: str) -> list[ET.Element]:
    return [child for child in element.iter() if tag_name(child.tag) == name]


def element_text(element: ET.Element | None) -> str:
    if element is None:
        return ""
    return clean(" ".join(part for part in element.itertext() if part and part.strip()))


def raw_process_text(element: ET.Element) -> str:
    parts: list[str] = []
    for child in element.iter():
        if tag_name(child.tag) == "especificacao":
            continue
        parts.extend(str(value) for value in child.attrib.values() if value)
        text = child.text.strip() if child.text and child.text.strip() else ""
        if text:
            parts.append(text)
    return clean(" ".join(parts))


def process_to_record(element: ET.Element, revista: dict[str, str]) -> dict[str, Any]:
    marca_el = first_child(element, "marca")
    marca_nome = element_text(first_child(marca_el, "nome")) if marca_el is not None else ""

    titulares = []
    titulares_el = first_child(element, "titulares")
    if titulares_el is not None:
        for titular in iter_children(titulares_el, "titular"):
            titulares.append(
                {
                    "nome": clean(titular.attrib.get("nome-razao-social")),
                    "pais": clean(titular.attrib.get("pais")),
                    "uf": clean(titular.attrib.get("uf")),
                }
            )

    despachos = []
    despachos_el = first_child(element, "despachos")
    if despachos_el is not None:
        for despacho in iter_children(despachos_el, "despacho"):
            despachos.append(
                {
                    "codigo": clean(despacho.attrib.get("codigo")),
                    "nome": clean(despacho.attrib.get("nome")),
                    "texto": truncate(element_text(despacho), 900),
                }
            )

    classes = []
    for classe in descendants(element, "classe-nice"):
        classes.append(
            {
                "codigo": clean(classe.attrib.get("codigo")),
                "status": truncate(element_text(first_child(classe, "status")), 160),
                "especificacao": truncate(element_text(first_child(classe, "especificacao")), 700),
            }
        )

    procuradores = []
    for procurador in descendants(element, "procurador"):
        nome = element_text(procurador)
        if nome and nome not in procuradores:
            procuradores.append(nome)

    raw_text = raw_process_text(element)
    processo_num = clean(element.attrib.get("numero"))
    fields = {
        "processo": processo_num,
        "marca": marca_nome,
        "procurador": " ".join(procuradores),
        "requerente": " ".join(item["nome"] for item in titulares),
        "despacho": " ".join(
            f"{item.get('codigo', '')} {item.get('nome', '')} {item.get('texto', '')}" for item in despachos
        ),
        "classe": " ".join(f"{item.get('codigo', '')} {item.get('status', '')} {item.get('especificacao', '')}" for item in classes),
        "texto": f"{processo_num} {raw_text}".strip(),
    }

    return {
        "processo": clean(element.attrib.get("numero")),
        "dataDeposito": clean(element.attrib.get("data-deposito")),
        "dataConcessao": clean(element.attrib.get("data-concessao")),
        "dataVigencia": clean(element.attrib.get("data-vigencia")),
        "marca": {
            "nome": marca_nome,
            "apresentacao": clean(marca_el.attrib.get("apresentacao")) if marca_el is not None else "",
            "natureza": clean(marca_el.attrib.get("natureza")) if marca_el is not None else "",
        },
        "requerentes": titulares,
        "procuradores": procuradores,
        "despachos": despachos,
        "classes": classes,
        "fields": fields,
        "revista": {
            "numero": revista["numero"],
            "data": revista["data"],
        },
        "links": {
            "pdf": revista.get("pdfUrl"),
            "xml": revista.get("xmlUrl"),
        },
    }


def contains_prepared_field(field: dict[str, Any], prepared_term: dict[str, str]) -> bool:
    """O termo precisa começar e terminar em limite de palavra: 000001 não casa com 829000001."""
    compact_term = prepared_term["compact"]
    if not compact_term or compact_term not in field["compact"]:
        return False
    tokens = field["tokens"]
    for start in range(len(tokens)):
        joined = ""
        for token in tokens[start:]:
            joined += token
            if joined == compact_term:
                return True
            if len(joined) >= len(compact_term):
                break
    return False


def is_bare_number(prepared_term: dict[str, str]) -> bool:
    return prepared_term["compact"].isdigit()


def term_hits(
    monitor_type: str,
    term: dict[str, str],
    prepared_fields: dict[str, dict[str, Any]],
) -> list[str]:
    if monitor_type == "processo":
        return ["processo"] if term["compact"] == prepared_fields["processo"]["compact"] else []
    # Número solto de OAB coincide com número de processo e de classe; não identifica ninguém.
    if monitor_type == "advogado" and is_bare_number(term):
        return []
    return [
        name
        for name, field in prepared_fields.items()
        if name != "processo" and contains_prepared_field(field, term)
    ]


def match_monitors(record: dict[str, Any], monitors: list[dict[str, Any]]) -> list[dict[str, Any]]:
    hits = []
    fields = {
        name: value
        for name, value in record["fields"].items()
        if name in {"marca", "procurador", "requerente", "despacho", "texto", "processo"}
    }
    prepared_fields = {
        name: {
            "compact": compact(value),
            "tokens": re.findall(r"[A-Z0-9]+", normalize(value)),
        }
        for name, value in fields.items()
    }

    for monitor in monitors:
        matched_terms = []
        matched_fields: set[str] = set()
        monitor_type = monitor.get("type", "advogado")
        for term in monitor["termsPrepared"]:
            term_fields = term_hits(monitor_type, term, prepared_fields)
            if term_fields:
                matched_terms.append(term["label"])
                matched_fields.update(field for field in term_fields if field != "texto")

        if matched_terms:
            hits.append(
                {
                    "id": monitor.get("id"),
                    "label": monitor.get("label"),
                    "type": monitor.get("type", "advogado"),
                    "matchedTerms": sorted(set(matched_terms)),
                    "fields": sorted(matched_fields) if matched_fields else ["texto"],
                }
            )

    return hits


def make_match_id(record: dict[str, Any], monitor_hits: list[dict[str, Any]]) -> str:
    dispatch_codes = ",".join(item.get("codigo", "") for item in record.get("despachos", []))
    monitors = ",".join(hit.get("id", "") for hit in monitor_hits)
    seed = "|".join(
        [
            str(record.get("revista", {}).get("numero", "")),
            str(record.get("processo", "")),
            dispatch_codes,
            str(record.get("marca", {}).get("nome", "")),
            monitors,
        ]
    )
    return hashlib.sha1(seed.encode("utf-8")).hexdigest()[:20]


def strip_private_fields(record: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in record.items() if key != "fields"}


class _LimitedZipStream:
    def __init__(self, stream: Any, max_bytes: int) -> None:
        self._stream = stream
        self._max_bytes = max_bytes
        self._read = 0
        self._tail = b""

    def read(self, size: int = -1) -> bytes:
        data = self._stream.read(size)
        self._read += len(data)
        if self._read > self._max_bytes:
            raise RuntimeError(f"XML descomprimido excedeu o limite permitido ({self._max_bytes} bytes)")
        if data:
            window = (self._tail + data).upper()
            if b"<!DOCTYPE" in window or b"<!ENTITY" in window:
                raise RuntimeError("XML do INPI contem declaracao DTD/ENTITY nao permitida")
            self._tail = window[-16:]
        return data


def scan_zip(zip_path: Path, revista: dict[str, str], monitors: list[dict[str, Any]], max_xml_bytes: int = MAX_ZIP_XML_BYTES) -> list[dict[str, Any]]:
    matches = []
    with zipfile.ZipFile(zip_path, "r") as archive:
        members = [name for name in archive.namelist() if name.lower().endswith(".xml")]
        if not members:
            raise RuntimeError(f"XML nao encontrado em {zip_path.name}")
        info = archive.getinfo(members[0])
        if info.file_size > max_xml_bytes:
            raise RuntimeError(f"XML em {zip_path.name} excede o limite de seguranca ({info.file_size} > {max_xml_bytes} bytes)")
        with archive.open(info) as raw_stream:
            stream = _LimitedZipStream(raw_stream, max_xml_bytes)
            for _event, element in ET.iterparse(stream, events=("end",)):
                if tag_name(element.tag) != "processo":
                    continue
                record = process_to_record(element, revista)
                monitor_hits = match_monitors(record, monitors)
                if monitor_hits:
                    record["monitores"] = monitor_hits
                    record["id"] = make_match_id(record, monitor_hits)
                    matches.append(strip_private_fields(record))
                element.clear()
    return matches


def without_bare_number_hits(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Ocorrências antigas achadas só pelo número solto da OAB não valem mais."""
    kept = []
    for item in items:
        hits = item.get("monitores")
        if not hits:
            kept.append(item)
            continue
        valid_hits = []
        for hit in hits:
            if hit.get("type", "advogado") != "advogado":
                valid_hits.append(hit)
                continue
            terms = [term for term in hit.get("matchedTerms", []) if not compact(term).isdigit()]
            if terms:
                valid_hits.append({**hit, "matchedTerms": terms})
        if valid_hits:
            kept.append({**item, "monitores": valid_hits})
    return kept


def merge_by_id(old_items: list[dict[str, Any]], new_items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    merged = {item.get("id"): item for item in old_items if item.get("id")}
    for item in new_items:
        merged[item["id"]] = item
    return list(merged.values())


def sort_matches(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return sorted(
        items,
        key=lambda item: (
            int(item.get("revista", {}).get("numero") or 0),
            str(item.get("processo") or ""),
        ),
        reverse=True,
    )


def summarize_statistics(matches: list[dict[str, Any]], revistas: list[dict[str, Any]]) -> dict[str, Any]:
    process_count = len({item.get("processo") for item in matches if item.get("processo")})
    latest = None
    if revistas:
        latest = sorted(revistas, key=lambda item: int(item.get("numero") or 0), reverse=True)[0]
    return {
        "totalMatches": len(matches),
        "totalRevistas": len(revistas),
        "totalProcesses": process_count,
        "latestRevista": {
            "numero": latest.get("numero"),
            "data": latest.get("data"),
        }
        if latest
        else None,
    }


def build_revista_summary(
    scanned: list[dict[str, Any]],
    existing: list[dict[str, Any]],
    matches: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    by_number = {item.get("numero"): item for item in existing if item.get("numero")}
    match_counts = Counter(str(item.get("revista", {}).get("numero")) for item in matches)
    for item in scanned:
        number = item["numero"]
        by_number[number] = {
            **item,
            "status": item.get("status", "lida"),
            "matchCount": match_counts.get(number, 0),
        }
    for number, item in list(by_number.items()):
        item["matchCount"] = match_counts.get(str(number), item.get("matchCount", 0))
    return sorted(by_number.values(), key=lambda item: int(item.get("numero") or 0), reverse=True)


def run(args: argparse.Namespace) -> int:
    monitors_raw = []
    if args.monitors_json:
        try:
            parsed = json.loads(args.monitors_json)
            if isinstance(parsed, list):
                monitors_raw = parsed
            elif isinstance(parsed, dict) and "monitors" in parsed:
                monitors_raw = parsed["monitors"]
        except Exception as err:
            print(f"Erro ao decodificar --monitors-json: {err}", file=sys.stderr)

    if not monitors_raw and args.config:
        config_path = Path(args.config)
        cfg = read_json(config_path, {})
        monitors_raw = cfg.get("monitors", [])

    if not monitors_raw:
        print("Aviso: Nenhum monitor de advogado configurado para o escaneamento.", file=sys.stderr)
        return 0

    monitors = load_monitors_from_raw(monitors_raw)
    data_path = Path(args.data)

    print(f"Iniciando varredura da RPI para {len(monitors)} advogado(s) monitorado(s)...", file=sys.stderr)
    try:
        page_html = fetch_text(args.source)
        available = parse_revistas(page_html)
    except Exception as err:
        print(f"Falha ao baixar indice do INPI: {err}", file=sys.stderr)
        return 1

    selected = complete_revistas(available, args.limit)
    if not selected:
        print("Nenhuma revista da Secao V - Marcas encontrada no indice do INPI", file=sys.stderr)
        return 1

    existing_data = read_json(data_path, {"matches": [], "revistas": []})
    new_matches: list[dict[str, Any]] = []
    scanned_revistas: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []

    with tempfile.TemporaryDirectory(prefix="atrium-inpi-") as temp_dir:
        temp_root = Path(temp_dir)
        for revista in selected:
            number = revista["numero"]
            print(f"Processando RPI {number} ({revista['data']})...", file=sys.stderr)
            zip_path = temp_root / f"RM{number}.zip"
            try:
                download_file(revista["xmlUrl"], zip_path, retries=args.download_retries, pause=args.pause)
                revista_matches = scan_zip(zip_path, revista, monitors)
                new_matches.extend(revista_matches)
                scanned_revistas.append({**revista, "status": "lida", "matchCount": len(revista_matches)})
                print(f"  RPI {number}: {len(revista_matches)} ocorrencia(s) encontrada(s)", file=sys.stderr)
            except Exception as error:
                message = clean(error)
                errors.append({"revista": number, "message": message})
                scanned_revistas.append({**revista, "status": "erro", "error": message, "matchCount": 0})
                print(f"  RPI {number} falhou: {message}", file=sys.stderr)
            time.sleep(args.pause)

    matches = sort_matches(merge_by_id(without_bare_number_hits(existing_data.get("matches", [])), new_matches))
    revistas = build_revista_summary(scanned_revistas, existing_data.get("revistas", []), matches)

    data = {
        "generatedAt": now_iso(),
        "source": {
            "rpiUrl": args.source,
            "section": SECTION,
        },
        "statistics": summarize_statistics(matches, revistas),
        "revistas": revistas,
        "matches": matches,
        "lastRun": {
            "startedAt": now_iso(),
            "scannedRevistas": len(scanned_revistas),
            "newMatchesThisRun": len(new_matches),
            "errors": errors,
            "monitors": [
                {
                    "id": monitor.get("id"),
                    "label": monitor.get("label"),
                    "type": monitor.get("type", "advogado"),
                    "oab": monitor.get("oab", ""),
                }
                for monitor in monitors
            ],
        },
    }

    write_json(data_path, data)
    print(f"Varredura concluida: {len(matches)} ocorrencia(s) acumulada(s), {len(new_matches)} nesta execucao.", file=sys.stderr)
    return 0


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Varredura RPI / INPI para o ATRIUM.")
    parser.add_argument("--limit", type=int, default=1, help="Quantidade de revistas recentes a processar (padrao: 1 para semanal).")
    parser.add_argument("--source", default=BASE_RPI_URL, help="URL do indice da RPI.")
    parser.add_argument("--config", default="", help="Caminho do arquivo config.json opcional.")
    parser.add_argument("--monitors-json", default="", help="JSON string com lista de monitores de advogados.")
    parser.add_argument("--data", default="data/inpi/inpi-dashboard.json", help="Arquivo de destino dos dados.")
    parser.add_argument("--pause", type=float, default=1.5, help="Pausa em segundos entre requisicoes.")
    parser.add_argument("--download-retries", type=int, default=4, help="Retentativas por arquivo.")
    return parser.parse_args()


if __name__ == "__main__":
    raise SystemExit(run(parse_args()))
