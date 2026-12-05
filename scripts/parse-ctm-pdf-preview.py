#!/usr/bin/env python3
"""Extrai MICCA/MICIA/discrepâncias/estatística do PDF em JSON para revisão.

Uso:
  python3 -m pip install pdfplumber
  python3 parse-ctm-pdf-preview.py entrada.pdf saida.json

Não escreve no banco. Valores inválidos são convertidos em null na estrutura normalizada,
mas continuam preservados em texto_fonte e avisos_extracao.
"""
from __future__ import annotations

import hashlib
import json
import re
import sys
from datetime import datetime
from pathlib import Path
from typing import Any

try:
    import pdfplumber
except ImportError as exc:
    raise SystemExit("Dependência ausente. Instale com: python3 -m pip install pdfplumber") from exc


def txt(value: Any) -> str:
    return " ".join(str(value or "").replace("\n", " ").split()).strip()


def texto_ou_none(value: Any) -> str | None:
    s = txt(value)
    return None if not s or s.upper() in {"N/A", "NA", "N.A.", "-", "—"} else s


def number(value: Any) -> float | None:
    s = txt(value).replace("R$", "").replace(" ", "")
    if not s or s.upper() in {"N/A", "NA", "-", "—"} or "VALOR!" in s.upper():
        return None
    if "," in s and "." in s:
        s = s.replace(".", "").replace(",", ".")
    elif "," in s:
        s = s.replace(",", ".")
    try:
        v = float(s)
        return v if v == v and abs(v) != float("inf") else None
    except ValueError:
        return None


def iso_date(value: Any) -> str | None:
    s = txt(value)
    if not s or s.upper() in {"N/A", "NA", "-", "—"}:
        return None
    try:
        return datetime.strptime(s, "%d/%m/%Y").date().isoformat()
    except ValueError:
        return None


def rows_for_page(page, predicate):
    for table in page.find_tables():
        rows = table.extract()
        if predicate(rows):
            return rows
    return []


def row_source(row: list[Any]) -> str:
    return " | ".join(txt(cell) for cell in row)


def record(entity: str, key: str, page: int, row_no: int, row: list[Any], data: dict[str, Any], warnings: list[str] | None = None):
    return {
        "entidade": entity,
        "chave_fonte": str(key),
        "pagina": page,
        "linha_fonte": row_no,
        "texto_fonte": row_source(row),
        "dados": data,
        "avisos_extracao": warnings or [],
    }


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    src, dst = map(Path, sys.argv[1:])
    blob = src.read_bytes()
    digest = hashlib.sha256(blob).hexdigest()
    linhas: list[dict[str, Any]] = []

    with pdfplumber.open(src) as pdf:
        # MICCA, páginas 1–4; o extrator reconhece a grade vetorial, não tenta inferir
        # valores visualmente. Células vazias continuam vazias e o texto de origem é retido.
        for page_i in range(min(4, len(pdf.pages))):
            page = pdf.pages[page_i]
            tables = page.find_tables()
            table_rows = next((t.extract() for t in tables if any(
                r and str(r[0] or "").strip().isdigit() and len(r) >= 24 for r in t.extract()
            )), [])
            for row_i, row in enumerate(table_rows, 1):
                if len(row) < 24:
                    continue
                n = txt(row[0])
                name = txt(row[1])
                if not re.fullmatch(r"\d{3}", n) or not name:
                    continue
                warnings: list[str] = []
                last_date_raw = txt(row[16])
                due_date_raw = txt(row[20])
                last_date = iso_date(last_date_raw)
                due_date = iso_date(due_date_raw)
                if last_date_raw and not last_date and last_date_raw.upper() not in {"N/A", "NA", "-"}:
                    warnings.append(f"Data de último serviço não interpretada: {last_date_raw}")
                if due_date_raw and not due_date and due_date_raw.upper() not in {"N/A", "NA", "-"}:
                    warnings.append(f"Data de vencimento não interpretada: {due_date_raw}")
                for idx, label in ((13, "horas do último serviço"), (17, "horas do vencimento")):
                    raw = txt(row[idx])
                    if raw.upper() == "#VALOR!":
                        warnings.append(f"{label} contém erro Excel #VALOR!")
                data = {
                    "numero_fonte": n, "nome": name,
                    "numero_da_peca": texto_ou_none(row[2]),
                    "numero_de_serie": texto_ou_none(row[3]),
                    "tsn": number(row[4]), "pousos_tsn": number(row[5]), "ciclos_tsn": number(row[6]),
                    "intervalo_horas_tbo_tlv": number(row[7]), "intervalo_meses_tbo_tlv": number(row[8]),
                    "intervalo_pousos_tbo_tlv": None, "intervalo_ciclos_tbo_tlv": None,
                    "horas_instaladas": number(row[9]), "pousos_instalados": number(row[10]),
                    "ciclos_instalados": number(row[11]), "data_instalada": iso_date(row[12]),
                    "horas_ultimo_servico": number(row[13]), "pousos_ultimo_servico": number(row[14]),
                    "ciclos_ultimo_servico": number(row[15]), "data_ultimo_servico": last_date,
                    "horas_vencimento": number(row[17]), "pousos_vencimento": number(row[18]),
                    "ciclos_vencimento": number(row[19]), "data_de_vencimento": due_date,
                    "horas_restantes": number(row[21]), "dias_disponiveis": number(row[23]),
                }
                # Mantém no source_text o caso especial: colunas intermediárias podem
                # estar vazias no formulário impresso, não são completadas por inferência.
                linhas.append(record("limites_micca", n, page_i + 1, row_i, row, data, warnings))

        # MICIA preenchida, se houver uma linha materialmente preenchida.
        if len(pdf.pages) >= 5:
            p = pdf.pages[4]
            rows = rows_for_page(p, lambda rs: any(r and txt(r[0]).upper() == "REGISTRO DE INSPEÇÕES" for r in rs))
            for row_i, row in enumerate(rows, 1):
                if len(row) < 17 or not txt(row[0]).isdigit() or not txt(row[1]):
                    continue
                warnings = []
                raw_due = txt(row[10])
                due = iso_date(raw_due)
                if raw_due and not due and raw_due.upper() not in {"N/A", "NA", "-"}:
                    warnings.append(f"Data prevista não interpretada: {raw_due}")
                data = {
                    "numero": txt(row[0]), "revisao": texto_ou_none(row[1]), "tipo": texto_ou_none(row[2]),
                    "tsn": number(row[3]), "intervalo_horas": None, "intervalo_meses": number(row[4]),
                    "intervalo_pousos": None, "intervalo_ciclos": None,
                    "data_entrada_servico": iso_date(row[5]), "data_saida_servico": iso_date(row[6]),
                    "horas_atual": number(row[7]), "data_referencia": iso_date(row[8]),
                    "horas_inspecao_prevista": number(row[9]), "data_inspecao_prevista": due,
                    "horas_disponiveis": number(row[11]), "dias_disponiveis": number(row[12]),
                    "tempo_servico_horas": number(row[13]), "local_manutencao": texto_ou_none(row[14]),
                    "oas_numero": texto_ou_none(row[15]), "status": texto_ou_none(row[16]),
                }
                linhas.append(record("inspecoes", txt(row[0]), 5, row_i, row, data, warnings))

        # Estatística do período: mantida como snapshot documental, não convertida em lançamentos.
        if len(pdf.pages) >= 7:
            rows = rows_for_page(pdf.pages[6], lambda rs: any(r and any("VALOR TOTAL" in txt(c).upper() for c in r) for r in rs))
            if rows:
                start = next((iso_date(r[1]) for r in rows if r and txt(r[0]).upper() == "INÍCIO" and len(r) > 1), None)
                end = next((iso_date(r[1]) for r in rows if r and txt(r[0]).upper() == "FIM" and len(r) > 1), None)
                def by_label(label: str):
                    return next((r for r in rows if r and txt(r[0]).upper().startswith(label)), None)
                customers = []
                for idx in (12, 14, 16, 18, 20, 22):
                    if idx >= len(rows):
                        continue
                    r = rows[idx]
                    label = txt(r[0])
                    if not label.startswith("CLIENTE"):
                        continue
                    pct = rows[idx + 1] if idx + 1 < len(rows) else []
                    customer = {
                        "identificador": label, "nome": txt(r[1]) or None,
                        "valor_total": txt(r[3]) or None, "abastecimento": txt(r[5]) or None,
                        "distancia_voada_nm": txt(r[7]) or None, "horas": txt(r[9]) or None,
                        "pousos": txt(r[11]) or None, "ciclos": txt(r[13]) or None,
                        "horas_por_ciclo": txt(r[15]) or None, "custo_hora": txt(r[17]) or None,
                        "custo_km": txt(r[19]) or None, "valor_medio_litro": txt(r[21]) or None,
                        "litros_hora": txt(r[23]) or None, "indice": txt(r[25]) or None,
                        "participacao_horas": txt(pct[9]) if len(pct) > 9 else None,
                        "participacao_pousos": txt(pct[11]) if len(pct) > 11 else None,
                        "participacao_ciclos": txt(pct[13]) if len(pct) > 13 else None,
                    }
                    customer["valores_normalizados"] = {
                        key: number(customer.get(key)) for key in (
                            "valor_total", "abastecimento", "distancia_voada_nm", "horas",
                            "pousos", "ciclos", "horas_por_ciclo", "custo_hora", "custo_km",
                            "valor_medio_litro", "litros_hora", "indice",
                        )
                    }
                    customers.append(customer)
                totals_row = rows[24] if len(rows) > 24 else []
                raw = [r for r in rows if r and any(txt(c) for c in r)]
                totals_raw = {
                    "valor_total": txt(totals_row[3]) if len(totals_row) > 3 else None,
                    "abastecimento": txt(totals_row[5]) if len(totals_row) > 5 else None,
                    "distancia_voada_nm": txt(totals_row[7]) if len(totals_row) > 7 else None,
                    "horas": txt(totals_row[9]) if len(totals_row) > 9 else None,
                    "pousos": txt(totals_row[11]) if len(totals_row) > 11 else None,
                    "ciclos": txt(totals_row[13]) if len(totals_row) > 13 else None,
                    "horas_por_ciclo": txt(totals_row[15]) if len(totals_row) > 15 else None,
                    "custo_hora": txt(totals_row[17]) if len(totals_row) > 17 else None,
                    "custo_km": txt(totals_row[19]) if len(totals_row) > 19 else None,
                    "valor_medio_litro": txt(totals_row[21]) if len(totals_row) > 21 else None,
                    "litros_hora": txt(totals_row[23]) if len(totals_row) > 23 else None,
                    "indice": txt(totals_row[25]) if len(totals_row) > 25 else None,
                }
                data = {
                    "conteudo_bruto": {
                        "periodo_inicio": start, "periodo_fim": end,
                        "clientes": customers, "totais": totals_raw,
                        "linhas_fonte": [[txt(cell) for cell in r] for r in raw],
                    },
                    "valores_normalizados": {
                        "totais": {key: number(value) for key, value in totals_raw.items()},
                        "clientes": [customer.get("valores_normalizados", {}) for customer in customers],
                    },
                }
                stat_line = record("estatistica", "estatistica-geral", 7, 1, raw[0], data, [])
                stat_line["linha_fonte"] = f"1-{len(raw)}"
                stat_line["texto_fonte"] = "\n".join(row_source(r) for r in raw)
                stat_line["linhas_fonte"] = [
                    {"pagina": 7, "linha_fonte": i + 1, "texto_fonte": row_source(r)}
                    for i, r in enumerate(raw)
                ]
                linhas.append(stat_line)

        # Discrepâncias, páginas 8–9.
        if len(pdf.pages) >= 8:
            page = pdf.pages[7]
            rows = rows_for_page(page, lambda rs: any(r and txt(r[0]).upper() == "DISCREPÂNCIAS" for r in rs))
            for page_i in range(7, min(9, len(pdf.pages))):
                page = pdf.pages[page_i]
                page_rows = rows if page_i == 7 else next((t.extract() for t in page.find_tables() if any(r and len(r) >= 12 and txt(r[0]).isdigit() for r in t.extract())), [])
                for row_i, row in enumerate(page_rows, 1):
                    if len(row) < 12 or not re.fullmatch(r"\d{4}", txt(row[0])) or not txt(row[1]):
                        continue
                    raw_due = txt(row[9])
                    due = iso_date(raw_due)
                    warnings = []
                    if raw_due and not due and raw_due.upper() not in {"N/A", "NA", "-"}:
                        warnings.append(f"Data prevista não interpretada: {raw_due}")
                    data = {
                        "numero": txt(row[0]), "descricao": txt(row[1]), "tsn": number(row[2]),
                        "data_observacao": iso_date(row[3]), "prazo_horas": number(row[4]),
                        "prazo_dias": number(row[5]), "horas_atual": number(row[6]),
                        "data_referencia": iso_date(row[7]), "horas_inspecao_prevista": number(row[8]),
                        "data_inspecao_prevista": due, "horas_disponiveis": number(row[10]),
                        "dias_disponiveis": number(row[11]), "local_manutencao": None, "oas_numero": None, "acao_corretiva": None, "status": None,
                    }
                    linhas.append(record("discrepancias", txt(row[0]), page_i + 1, row_i, row, data, warnings))

    # Somente gravamos um arquivo local de prévia; nenhuma escrita no D1 é feita aqui.
    payload = {
        "nome_arquivo": src.name,
        "sha256": digest,
        "data_referencia": "2026-12-04",
        # Metadados de processamento separados do snapshot estatístico documental.
        # A tabela estatística é uma linha entidade=estatistica dentro de linhas.
        "metadados_extracao": {"paginas_pdf": 11, "linhas_extraidas": len(linhas)},
        "linhas": linhas,
    }
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    counts: dict[str, int] = {}
    for line in linhas:
        counts[line["entidade"]] = counts.get(line["entidade"], 0) + 1
    print(json.dumps({"arquivo": str(dst), "sha256": digest, "linhas_por_entidade": counts,
                      "avisos": sum(bool(x["avisos_extracao"]) for x in linhas)}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
