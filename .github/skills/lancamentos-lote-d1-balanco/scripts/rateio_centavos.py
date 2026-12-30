#!/usr/bin/env python3
"""Rateia um total em centavos por pesos/percentuais usando maior resto.

Mesma regra de distribuirCentavos/allocateCentsByPercentages do backend:
a soma das partes é exatamente o total, sem sobra nem falta de 1 centavo.

Exemplos:
  Terços iguais de R$ 473,00:
    python3 rateio_centavos.py 47300 33.333 33.333 33.334
  Percentuais de uso (DECEA translado):
    python3 rateio_centavos.py 23973 61.40 35.25 3.35
"""

import sys


def distribuir_centavos(total: int, pesos: list[float]) -> list[int]:
    if total < 0:
        raise ValueError("total deve ser não negativo")
    if any(p < 0 for p in pesos):
        raise ValueError("pesos devem ser não negativos")
    soma = sum(pesos)
    if not soma:
        if total:
            raise ValueError("sem base de rateio: informar percentual ou horas")
        return [0] * len(pesos)
    valores = [total * p / soma for p in pesos]
    partes = [int(v) for v in valores]  # floor para não negativos
    ordem = sorted(range(len(pesos)), key=lambda i: (-(valores[i] - partes[i]), i))
    sobra = total - sum(partes)
    for k in range(sobra):
        partes[ordem[k]] += 1
    return partes


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__.strip())
        return 2
    total = int(argv[1])
    pesos = [float(x.replace(",", ".")) for x in argv[2:]]
    partes = distribuir_centavos(total, pesos)
    for peso, parte in zip(pesos, partes):
        print(f"{peso}\t{parte}")
    print(f"TOTAL\t{sum(partes)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
