# Timecode Teatro

Server di regia per spettacoli dal vivo: timecode condiviso, uscita LTC, scaletta scene,
monitor per palco/quinte/camerini, chiamate e registro della serata.

## Avvio

```bash
npm install
npm start
```

| Pagina | Indirizzo |
|---|---|
| Regia | `http://localhost:3000/master.html` |
| Monitor (HTTP) | `http://<ip>:3000` |
| Monitor (HTTPS, schermo sempre acceso) | `https://<ip>:3443` |

I monitor si collegano inquadrando il QR nel pannello **Connetti Client**.
Con HTTPS al primo accesso il telefono mostra un avviso (certificato locale):
tocca *Avanzate → Procedi*. Serve a tenere lo schermo sempre acceso.

## Opzioni (variabili d'ambiente)

| Variabile | Default | Uso |
|---|---|---|
| `PORT` | 3000 | porta HTTP |
| `HTTPS_PORT` | 3443 | porta HTTPS |
| `HTTPS=0` | attivo | disattiva HTTPS |
| `CERT_FILE` / `KEY_FILE` | — | certificato proprio (es. `mkcert`, niente avviso sui telefoni) |
| `MASTER_PIN` | — | PIN richiesto per aprire la regia |
| `PUBLIC_HOST` | IP rilevato | IP da usare nel QR se quello rilevato è sbagliato |
| `DATA_DIR` | `./data` | cartella di stato, registri e certificati |

Esempio: `MASTER_PIN=2468 npm start`

## Funzioni per la serata

- **Ruoli dei monitor**: in regia, sotto ogni dispositivo, scegli *Palco, Quinte, Camerini,
  Luci, Audio* o *Generale*: cambia la vista del monitor e permette di mandare messaggi a un gruppo.
  Si può aprire un monitor già in un ruolo con `/?ruolo=camerini`.
- **Scena successiva**: ogni monitor mostra "PROSSIMA ▸" con nome e note.
- **Chiamate**: imposta l'orario d'inizio → chiamate automatiche a 30, 15, 5 e 1 minuto.
  L'intervallo fa le chiamate a 5 e 1 minuto. Lo START del timecode chiude il countdown.
  Ci sono anche i pulsanti per le chiamate manuali.
- **Registro serata**: ogni cambio scena, start/stop, messaggio, chiamata e nota viene registrato.
  Le durate delle scene si basano sul timecode (l'intervallo non le gonfia) e si confrontano con
  la replica precedente. *Nuova replica* archivia il registro, *CSV* lo scarica per Excel.
- **Senza Internet**: font e librerie sono serviti dal server; regia e monitor sono installabili come app.

## Scaletta CSV

Intestazioni riconosciute: `Scena`, `Nome`, `Note` (separatore `;` o `,`).

```csv
Scena;Nome;Note
1;Prologo;Luci basse
2;Il bosco;Entra il coro
```

## Scorciatoie in regia

`Spazio` start/stop · `←` `→` scena · `C` ciak · `M` messaggio
