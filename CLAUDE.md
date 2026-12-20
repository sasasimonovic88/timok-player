# IPTV Player za Android TV (TiviMate-like)

Aplikacija je brendirana za TIM-OK Digital. Primarna platforma je Android TV / Google TV / Fire TV (upravljanje daljinskim, D-pad). Telefon/tablet raspored nije cilj.

## Pravila rada (važno)

- Radi **iterativno po fazama** (vidi "Faze"). Ne pravi sve odjednom. Na kraju svake faze: build mora da prolazi, ukratko mi reci šta je urađeno i šta da testiram na uređaju.
- Posle svake veće izmene pokreni `./gradlew assembleDebug` i ispravi greške pre nego što nastaviš.
- Pre pisanja koda za fazu, predloži kratak plan (fajlovi/paketi) i sačekaj potvrdu samo ako postoji stvarna dilema. Inače nastavi.
- Ne dodaj biblioteke koje nisu navedene bez kratkog obrazloženja.
- Nikada ne hardkoduj kredencijale ili stvarne adrese servera u kodu koji se komituje. Koristi `local.properties` / `BuildConfig` za sideload varijantu (vidi "Build varijante").
- Bez analitike, bez crash-reportera trećih strana, bez reklama.
- Komentari u kodu na engleskom, korisnički tekstovi u `strings.xml` (srpski + engleski).

## Tehnološki stack

- Kotlin, Jetpack Compose + `androidx.tv:tv-material` / `tv-foundation` (fokus, D-pad)
- Media3 (ExoPlayer): HLS, MPEG-TS (progressive/TS), RTSP
- Mrežni sloj: OkHttp + Retrofit + kotlinx.serialization (ili Moshi)
- Baza: Room; podešavanja: DataStore
- DI: Hilt (ili Koin ako je jednostavnije)
- Slike/logoi: Coil sa disk kešom
- Pozadinski poslovi: WorkManager
- XMLTV parsiranje: streaming parser (`XmlPullParser`), nikako DOM, fajl može biti stotine MB
- minSdk 23 (Android 6, stari TV boxovi), targetSdk najnoviji stabilan
- Arhitektura: MVVM, jedan modul `app` za početak, paketi po funkciji (`data`, `domain`, `ui/...`, `player`)

## Izvor podataka: Xtream Codes (primarno)

Korisnik unosi: server (host:port), username, password. Sve ostalo (kanali, EPG, VOD) dolazi sa istog servera.

- Autentikacija / info o nalogu: `GET {server}/player_api.php?username=U&password=P`
  (`user_info`: status, exp_date, max_connections; `server_info`)
- Kategorije uživo: `...&action=get_live_categories`
- Kanali uživo: `...&action=get_live_streams` (opciono `&category_id=`)
- Stream URL uživo: `{server}/live/{username}/{password}/{stream_id}.m3u8` — od 0.6.3 aplikacija prvo traži `.ts`, a posle 2 neuspela pokušaja `.m3u8` (vidi „0.6.3“); nema podešavanja formata.
- EPG (glavni način): `GET {server}/xmltv.php?username=U&password=P` (veliki XMLTV fajl, parsirati streaming-om u pozadini, keširati u Room)
- EPG (rezerva, po kanalu): `...&action=get_short_epg&stream_id=ID&limit=N`
- VOD/serije (kasnije): `get_vod_categories`, `get_vod_streams`, `get_series`, `get_series_info`, `get_vod_info`
- Catch-up (kasnije, ako kanal ima `tv_archive=1`): `{server}/timeshift/{username}/{password}/{duration_min}/{YYYY-MM-DD:HH-MM}/{stream_id}.ts`

Napomene:
- EPG vremena su često u UTC ili u serverskoj zoni. Predvidi podešavanje pomeraja (sati) po playlisti.
- Poštuj `max_connections`. Pri zameni kanala zatvori prethodni stream pre otvaranja novog.
- M3U/M3U8 URL je **opciona rezervna** opcija (`group-title`, `tvg-logo`, `tvg-id`, `tvg-name`). Implementiraj iza istog interfejsa `PlaylistSource` kao i Xtream, da se lako dodaje.

## Funkcije po fazama

Oznake: **M** = MVP, **F2** = druga faza, **O** = opciono/kasnije.

### 1. Playlist i izvori
- Dodavanje Xtream naloga: server, korisničko ime, lozinka, provera kroz `player_api.php` (M)
- Dodavanje preko M3U/M3U8 URL-a, kao rezerva (O)
- Više playlisti/profila uz brzo prebacivanje (F2)
- Automatsko osvežavanje liste (interval u podešavanjima) i ručno osvežavanje (F2)
- Opciono polje User-Agent po playlisti. Podrazumevano fiksan, **neutralan** User-Agent (`VLC/3.0.20 LibVLC/3.0.20`, `AppModule.userAgent`) koji se šalje i za API pozive i za ExoPlayer. Ranije je bio prepoznatljiv `TIMOK-Player/<verzija>`, ali ga je provajder blokirao (vidi „Posle 0.6.0“), pa je odlučeno da se aplikacija ne predstavlja kao TIMOK. Custom headeri nisu potrebni (F2)

### 2. Kanali
- Lista kanala sa logoom i brojem kanala (M)
- Grupe/kategorije sa servera (M)
- Favoriti i sopstvene grupe, uz **ručno sortiranje favorita**: long-press na kanal uključuje režim "Premesti", D-pad gore/dole pomera, OK potvrđuje, Back otkazuje. Redosled se čuva u bazi (polje `position`) (M)
- Pretraga kanala (F2)
- Sakrivanje kanala/grupa, promena redosleda grupa (F2)
- Zaključavanje kanala/grupa PIN-om, roditeljska kontrola (O)
- "Poslednje gledano" (F2)

### 3. Reprodukcija
- HLS, MPEG-TS i RTSP preko Media3/ExoPlayer (M)
- Prelazak kanala gore/dole i direktan unos broja kanala (M)
- Automatsko ponovno povezivanje pri prekidu streama (M)
- Info traka pri promeni kanala: naziv, logo, **trenutna i sledeća emisija** sa progresom (M)
- Povratak na prethodni kanal (F2)
- Izbor audio traga i titlova (F2)
- Izbor dekodera (hardverski/softverski) i podešavanje bafera (F2)
- Format slike: 16:9, 4:3, zoom, fit (F2)

### 4. EPG (TV vodič)
- Učitavanje XMLTV sa istog Xtream servera, bez posebnog polja za EPG URL; parsiranje u pozadini i keširanje u Room (M)
- Trenutna i sledeća emisija u listi kanala i na info traci (M)
- Vodič u obliku mreže (kanali × vreme) (F2)
- Detalji emisije (opis, trajanje) (F2)
- Podešavanje vremenske zone/pomeranja EPG-a (F2)
- Podsetnici za emisije (O)

### 5. Catch-up, timeshift
- Catch-up/arhiva za kanale sa `tv_archive` (O)
- Pauza/premotavanje uživo (timeshift) (O)

### 6. VOD (filmovi i serije)
- Zasebni ekrani za filmove i serije (Xtream) (O)
- Nastavak gledanja od mesta prekida (O)

### 7. Korisnički interfejs (TV)
- Potpuna D-pad navigacija i ispravan fokus na svim ekranima (M)
- Pregled liste kanala preko playera (OK/strelice) (M)
- Brze prečice na daljinskom: CH+/CH-, brojevi, boje (F2)
- Teme/izgled i veličina fonta (O)

### 8. Podešavanja
- Upravljanje playlistama (M)
- Podešavanja plejera: dekoder, bafer, format slike, m3u8/ts (F2)
- Jezik interfejsa: srpski/engleski (F2)
- Automatsko pokretanje pri startu uređaja i direktan ulazak u poslednji kanal (F2)
- Backup/restore podešavanja i favorita (O)

### 9. Tehničko
- Room baza i keširanje logoa (M)
- Obrada grešaka i poruka: neispravni podaci za prijavu, prazna lista, istekao nalog, nema mreže (M)
- Bez analitike, jasna politika privatnosti (M)
- Rad u pozadini (WorkManager) za osvežavanje liste/EPG-a (F2)

### 10. Brendiranje i distribucija (TIM-OK Digital)
- Brendiranje: naziv, ikona, boje, splash, TV banner (M)
- Daljinsko ažuriranje: provera verzije sa mog servera (JSON sa `versionCode`, `apkUrl`, `changelog`) za sideload distribuciju (F2)
- Ekran sa podacima za podršku / kodom za aktivaciju (O)

## Build varijante (product flavors)

- `sideload`: server može biti unapred upisan preko `local.properties` (korisnik unosi samo username/password), uključena provera ažuriranja sa mog servera.
- `play`: bez unapred ubačenog servera ili sadržaja, korisnik sam unosi svoj nalog. Bez self-update mehanizma (Play politika).

## TV UX pravila

- Svaki interaktivni element mora imati vidljiv fokus (jasan okvir/skaliranje).
- Back dugme uvek vraća na logičan prethodni nivo; iz playera zatvara overlay pa tek onda izlazi.
- Overlay (lista kanala, info traka) se automatski zatvara posle nekoliko sekundi neaktivnosti.
- Ne blokiraj UI nit pri učitavanju hiljada kanala: koristi paginaciju/`LazyColumn` sa stabilnim ključevima i Room `Flow`.
- Testirati na realnom Android TV uređaju, ne samo na emulatoru.

## Faze

1. **Faza 1 (MVP):** projekat i tema/brendiranje, Xtream prijava, kategorije i kanali u Room, lista kanala sa grupama, player (HLS/TS) sa zamenom kanala i brojevima, auto-reconnect, favoriti sa ručnim sortiranjem, XMLTV EPG, info traka sa trenutnom/sledećom emisijom, obrada grešaka.
2. **Faza 2:** pretraga, poslednje gledano, prethodni kanal, vodič (mreža), audio/titl izbor, podešavanja plejera, više profila, auto-refresh, jezici, auto-start, update provera.
3. **Faza 3 (opciono):** VOD/serije, catch-up, timeshift, PIN, backup/restore, M3U.

Faza 1 je završena, a veći deo Faze 2 i deo Faze 3 takođe. Trenutno stanje i sledeći koraci su ispod.

## Trenutno stanje (ažurirano 2026-12-05)

**Poslednja verzija: 0.6.3 (versionCode 27)**, `sideloadRelease`, potpisana release ključem (`CN=TIM-OK Digital`, podaci za potpis u `local.properties`). APK: `app/build/outputs/apk/sideload/release/TIMOK-Player-0.6.3.apk`; R8 mapiranja objavljenih verzija (za retrace padova) su u `mappings/` (u `.gitignore`). Za testiranje na sopstvenom boxu koristi se `assembleSideloadStaging` (release brzina, debug ključ, ne distribuira se). Release i staging imaju različit potpis, pa se ne mogu instalirati jedan preko drugog bez brisanja podataka. Kod je na GitHub-u: javni repozitorijum `sasasimonovic88/timok-player` (grana `main`); `local.properties` i `signing/` se nikad ne komituju. Sistemska Java na Macu je 8, pa za `./gradlew` treba `JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"`.

**APK-ovi za boxove:** `apks/` u projektu (u `.gitignore`, nikad se ne komituje) sadrži tuđe aplikacije koje koristimo na boxovima (LeanKey tastatura, TiviMate, TizenTube, Stremio, Aurora Store, launcher...), sa spiskom i uputstvom za instalaciju u `apks/README.md`.

### Objava nove verzije (sideload, samo-ažuriranje preko GitHub Releases)

1. Podigni `versionCode`/`versionName` u `app/build.gradle.kts`, napiši `release-notes/<verzija>.md` (srpski, kratke stavke). Uz njega prevodi `release-notes/<verzija>.en.md`, `.de.md`, `.sk.md`: aplikacija (od 0.5.7) prikazuje promene na jeziku aplikacije (`changelogs` u `update.json`, `R.string.update_changelog_language`), a bez prevoda srpski. Starije verzije čitaju samo polje `changelog` (srpski).
2. `./gradlew assembleSideloadRelease`, kopiraj `app-sideload-release.apk` u `TIMOK-Player-<verzija>.apk`.
3. `scripts/make-update-json.sh release-notes/<verzija>.md` → `update.json` (versionCode, apkUrl, sha256, changelog).
4. Komituj, pa iz korisnikovog terminala (sandbox nema pristup GitHub-u): `git push` i `gh release create v<verzija> <apk> <update.json> --title ... --notes-file release-notes/<verzija>.md`.
Aplikacija čita `timok.updateUrl` = `.../releases/latest/download/update.json` (stalni link na poslednji release), proverava jednom dnevno pri pokretanju i na zahtev (O aplikaciji → Proveri ažuriranja), preuzima APK, proverava SHA-256 i otvara sistemski instaler. Release i staging imaju različit ključ: ažuriranje radi samo na release instalacijama.

### Urađeno

- **Nalog i lista:** Xtream prijava sa ponovnim pokušajem (3×), izmena adrese servera bez gubitka favorita (Podešavanja → Nalog), potvrda pre „Ukloni nalog“, automatsko osvežavanje (WorkManager na 12 h + pri vraćanju u aplikaciju; kanali posle 24 h, EPG posle 11 h).
- **Kanali:** grupe, favoriti sa ručnim sortiranjem, sakrivanje kategorija (uživo, filmovi, serije), unos broja kanala u plejeru i iz menija (lista kanala, filmovi, serije, detalji, arhiva — `MainViewModel` + `Routes.NUMBER_ENTRY` u `AppNavHost`; ne na ekranima sa tekstualnim poljima; ista pravila kao u plejeru: prvo pozicija u omiljenim, pa broj kanala), lista prelazi u fullscreen posle 20 s neaktivnosti, dijalog za izlaz.
- **Reprodukcija:** Media3 (HLS/TS/RTSP), m3u8 sa rezervom na ts, auto-reconnect, info traka sa trenutnom/sledećom emisijom i oznakama streama, audio/titl izbor, format slike, tajmer za gašenje, ponovno učitavanje, FFmpeg audio dekoderi (sopstveni LGPL build, vidi `THIRD_PARTY_NOTICES.md`), ograničenje videa na rezoluciju ekrana (zbog 4K na slabim boxovima), „Kompatibilni prikaz videa“ (TextureView umesto SurfaceView, zbog tragova menija na nekim TCL TV-ima), sigurni DNS (DoH, zbog DNS blokade kod mts-a), spoljni plejer (sistemski izbor: VLC, MX…) za filmove, serije i kanale.
- **Ograničen bafer plejera (0.4.8):** ExoPlayer bafer je ograničen na 1/4 Java heap-a (16–64 MB, na boxu sa 128 MB to je 32 MB). Podrazumevani bafer (do 50 s, ~144 MB) je na 4K HEVC kanalu (20+ Mb/s) punio ceo heap za par sekundi i aplikacija je pucala sa `OutOfMemoryError`.
- **Dolby Vision bez DV dekodera:** `FallbackRenderersFactory` (`player/DolbyVisionFallback.kt`) pušta DV profile 4/7/8 (`dvhe`/`dvh1`) preko HEVC dekodera (osnovni HDR10 sloj) kada uređaj nema Dolby Vision dekoder; Media3 sam to radi samo za profil 8. Profil 5 (IPT boje) se ne dira. Kada nijedan dekoder ne može da prikaže video, plejer prikazuje poruku „format videa nije podržan“ (`REASON_VIDEO_FORMAT`) umesto zvuka preko crnog ekrana; video trake se upisuju u log. Na boxu 4K DV profil 7 film ima sliku, ali u zahtevnim scenama pada na ~13 fps (dekoder boxa ne stiže 4K HEVC 10-bit).
- **Upozorenje za spor dekoder:** `LivePlayer.slowDecoding` se podiže kada je u 10 s stvarnog gledanja (posle 10 s „zagrevanja“ od starta ili baferovanja) ≥40% slika odbačeno zbog kašnjenja i prikazano manje od 20 fps — beIN 4K (8-bit, 50 fps) odbaci do 25% a izgleda tečno, pa ne sme da okine; `SlowDecodingNotice` tada dvaput prikaže toast „uređaj ne stiže… probaj HD verziju“ (jednom po sadržaju). Provereno na boxu na Stingray Now 4K (1605): 463 od 551 slike odbačeno, poruka se pojavila posle ~12 s. Info traka prikazuje rezoluciju iz formata trake (ne 3840×2176 iz dekodera).
- **Watchdog za zastoj:** VOD koji ne krene odbija se tek kada 20 s ne stiže ništa (najviše 2 min čekanja). Spori serveri i MP4 sa indeksom na kraju fajla tako više nisu pogrešno odbijeni kao „nepodržani“.
- **EPG:** XMLTV sa servera ili ručni linkovi; ugrađeni epgshare01 vodiči (≈70 zemalja + servisi) popunjavaju kanale bez programa; uparivanje po ID-ju i po nazivu, uz proveru zemlje (EXYU/EN/DACH grupe), da kanali ne dobiju program na pogrešnom jeziku.
- **VOD:** filmovi i serije, „Nastavi gledanje“, detalji, nastavak od mesta prekida, sledeća epizoda. Sortiranje kroz listu opcija: redosled servera, najnovije dodato, ocena, godina (iz naziva), naziv A–Z. **„Moja lista“** (0.4.7): dugme „+ Moja lista“ / „✓ Moja lista“ na detaljima filma i serije, kategorija „Moja lista“ ispod „Nastavi gledanje“ (najnovije dodato prvo, bez sortiranja, vidi se samo kada nije prazna). Naslov ostaje dok ga korisnik ne ukloni, kao na Netflixu. Tabela `watchlist` (Room v5, AutoMigration 4→5). Testirano na Hisense TV-u. Na Filmovima/Serijama se umesto uživo kanala prikazuje mirna pozadina sa logom (kanal se zaustavlja i vraća na TV ekranima).
- **0.5.1:** prethodni kanal (sama 0 ili KEYCODE_LAST_CHANNEL, u plejeru i iz menija; `PlaybackController.previousChannel` = poslednji stvarno otvoren kanal), grupa „Poslednje gledano“ (`GroupKey.Recent`, 10 kanala po nalogu u DataStore; pušta se u grupi „Svi kanali“ da gore/dole ne skače), obojeni tasteri u plejeru (crveni favorit, zeleni program, žuti titl, plavi format), arhiva iz programa kanala (uparivanje sa arhivom servera po početku ±10 min, jer timeshift traži vreme servera), dugme „Proveri ažuriranja“ ispod QR koda, skrol pločica u podešavanjima.
- **Posle 0.5.1 (0.5.2):** unos broja kanala na jednom mestu (`ui/ChannelNumberEntry.kt`); broj otkucan na Filmovima više ne pregazi pauzirani kanal; kanal iz „Poslednje gledano“ se pušta u grupi Omiljeni ako je omiljen, inače Svi kanali (`ChannelsViewModel.playGroupFor`, na sva tri ulaza u plejer); kompaktne kartice u podešavanjima; Izgled: **Animacije** uklj./isklj. (`AppPrefs.animations` → `LocalAnimations` + `motion(...)` u `ui/theme/Motion.kt`, skrol fokusa preko `BringIntoViewSpec` snap), **paneli se zatvaraju posle** 3/5/10 s (`AppPrefs.panelTimeoutMs` skalira info traku, listu, opcije, VOD kontrole), **lista u ceo ekran posle** 10 s/20 s/1 min/nikad; sve tri vrednosti su u rezervnoj kopiji.
- **Izgled, druga faza (0.5.2):** **Boja** narandžasta/plava/zelena/ljubičasta (`AppPrefs.accent` → `Brand.Accent` je snapshot state, pa sva mesta koja koriste akcentnu boju prate izbor), **Kompaktna lista kanala** (red 60 umesto 86 dp, bez „Sledi:“, i u brzoj listi plejera; `ChannelRowModifier` je sada `@Composable` getter), **Detalji streama na info traci** (isključeno: ostaju samo audio trake, titl, arhiva), **Sat tokom gledanja** (`WatchClock` u gornjem desnom uglu, krije se dok je otvorena brza lista/opcije ili unos broja). Sve u rezervnoj kopiji. Provereno na boxu.
- **0.5.4:** **format slike** sada ima Original / 16:9 / 4:3 / Popuni / Razvuci (`AspectMode.forcedRatio`: 16:9 i 4:3 se dobijaju `Modifier.aspectRatio` oko PlayerView-a + RESIZE_MODE_FILL). Ranija tri formata daju istu sliku kada su video i ekran oba 16:9, pa je izgledalo da „ne radi“ (prijava sa VOX TV-a). **Margina ekrana** 0/2/4/6 % (Izgled; padding oko `NavHost`, video ostaje preko celog ekrana) za TV-e sa overscan-om koji seku meni i info traku. Provereno na boxu. **Crna podloga ispod videa** (`VideoBackground`): prozor nema sopstvenu pozadinu, pa su se pored slike 4:3 i posle zatvaranja menija videli delovi belog launchera ispod aplikacije.
- **Tajmer preimenovan (0.5.4):** „Zaustavi gledanje posle“ (umesto „Tajmer za gašenje“), sa objašnjenjem ispod fokusirane stavke i u dijalogu upozorenja: zaustavlja reprodukciju, pokreće screensaver i zatvara aplikaciju; TV se gasi samo ako box (spavanje) i TV (HDMI-CEC) to podržavaju — aplikacija sama ne može da ugasi TV.
- **Dnevnik grešaka (0.5.4):** `data/log/ErrorLog.kt` – lokalni fajl sa poslednjih 30 događaja: padovi (uncaught exception handler, instaliran prvi u `TimokApp.onCreate`), greške reprodukcije (jednom po tipu i sadržaju), odustajanje plejera (`LivePlayer.fail`), spor dekoder. Sve prolazi kroz `ErrorLog.sanitize` (korisničko ime i lozinka iz URL-ova → `***`). O aplikaciji → „Dnevnik grešaka (N)“: prikaz, „Sačuvaj u fajl“ (SAF), „Obriši“. Bez servisa trećih strana. Provereno na boxu.
- **Preklapanje emisija (0.5.4):** `epg/ScheduleCleanup.kt` (`cleanSchedule`) za TV vodič i program kanala: emisija većinom pokrivena prethodnom (ista emisija iz dva vodiča sa par minuta razlike) se izbacuje, a ona koja samo malo ranije počinje dobija početak na kraju prethodne.
- **Podsetnici za emisije (0.5.4):** `data/reminder/ReminderManager.kt` (SharedPreferences, provera na 15 s dok aplikacija radi; 2 min pre početka `due` → `ui/ReminderPopup.kt` iznad svih ekrana sa „Gledaj“/„Zatvori“, sam se zatvara posle 1 min; propušteni stariji od 10 min se tiho brišu). TV vodič: OK na budućoj emisiji → izbor „Podseti me / Program kanala“; Program kanala: OK na budućoj emisiji uključuje/isključuje podsetnik; 🔔 označava emisije sa podsetnikom. Radi samo dok je aplikacija otvorena. Provereno na boxu.
- **Dekoder posle standby-a (0.5.5):** na Amlogic boxu (S905X3, Android 9) kernel u standby-u na ~10 min pokuša suspend, odmah ga prekine, i posle toga hardverski dekoder ne radi do restarta (`ammvdec_* driver probe failed`, crna slika posle paljenja TV-a; firmverska greška, javlja se i bez aplikacije). `system/StandbyWakeLock.kt` na SCREEN_OFF pokreće `StandbyService` (foreground servis, `specialUse`, drži PARTIAL_WAKE_LOCK; običan wake lock Android 9 isključi kad proces postane keširan), na SCREEN_ON ga gasi. Podešavanje Reprodukcija → „Ispravan dekoder posle standby-a“ (`AppPrefs.standbyAwake`, podrazumevano uključeno samo kad je `Build.HARDWARE` amlogic; namerno nije u rezervnoj kopiji jer zavisi od uređaja). Provereno na boxu 192.168.0.115: spavanje preko tačke suspend-a, dekoder radi. Za `play` flavor `specialUse` FGS traži obrazloženje u Play Console.
- **Izbor jezika (0.5.5):** u Izgledu jedan red „Jezik — <trenutni> ▾“; OK otvara listu jezika (`LanguageDialog` u `SettingsScreen.kt`, isti stil kao `SortDialog`), fokus na trenutnom, Back zatvara. Provereno na boxu.
- **Radio ekran (0.5.5):** kada uživo kanal ima zvuk bez videa (`LivePlayer.audioOnly`), umesto crne slike `ui/player/RadioScreen.kt` (crta se u `VideoBackground` iznad videa, ispod svih ekrana): logo kanala (do učitavanja i bez loga ikonica `ic_radio`), naziv, ekvilajzer, „Sada: … · do …“ sa napretkom, sat (ako je „Sat tokom gledanja“ isključen), blagi krugovi u akcentnoj boji; ceo blok se polako pomera (zbog ekrana koji pamte sliku), animacije prate podešavanje. Provereno na boxu (68 Play Radio, 67 TDI Radio); logo sa servera za radio kanale se kod trenutnog provajdera ne učitava, pa prikaz sa logom nije viđen uživo.
- **0.5.6:** **više naloga** — Podešavanja → Nalog: lista naloga (OK prebacuje), „+ Dodaj nalog“ (`Routes.LOGIN_ADD`, Back vraća), naziv naloga; ponovna prijava istim serverom+korisnikom ažurira postojeći nalog. Brzo prebacivanje: ikonica naloga na dnu levog menija kada postoje bar 2 naloga (`LocalAccountSwitch`, `AccountPickerDialog`). Prebacivanje (`MainViewModel.switchAccount`/`onAccountChanged`) zaustavlja plejer, briše prethodni kanal i podsetnike i kreće od liste kanala novog naloga; poslednji kanal/grupa se pamte po nalogu (`SettingsStore.lastWatched(playlistId)`, stari globalni ključevi se prenose pri prvom čitanju). Uklanjanje aktivnog naloga prelazi na sledeći, prijava samo ako nema drugih. **Video dekoder** hardverski/softverski (`PreferenceCodecSelector`) i **bafer** automatski/kratak/dug (`AdjustableLoadControl` oko `DefaultLoadControl`, bajt-ograničenje ostaje) u Reprodukciji, `player/PlayerTuning.kt`; primenjuju se odmah (`PlaybackController.restartLive`), nisu u rezervnoj kopiji. **Poruka „Server je odbio pristup“** kad server vrati 401/403 (`LivePlayer.REASON_ACCESS_DENIED`). `TvButton` sam prati fokus (Surface iz tv-material nije prikazivao programski fokus). Pri prebacivanju se briše i poslednja slika starog kanala (`LivePlayer.clear`). Provereno na Amlogic boxu .115: dodavanje, prebacivanje (meni i Podešavanja), uklanjanje naloga, softverski dekoder (OMX.google.h264, 1080p glatko), kratak bafer.
- **Posle 0.5.6 (nije izdato):** meni opcija u plejeru (`OptionsPanel`) uvek ima sekciju „Audio“: sa jednim izvorom siva informacija „… (jedini)“ bez fokusa, sa više izvora izbor kao ranije; providni logo TIM-OK Digital (35%) na dnu panela, ispod liste. Provereno na boxu .115. **EPG uparivanje po nazivu:** kanal iz zemlje čiji je ugrađeni vodič uključen (npr. HR) iz susednog ex-YU vodiča dobija program samo privremeno (`XmltvParser` `weakKeys`); vodič njegove zemlje ga kasnije zamenjuje (`EpgRepository`, `ProgramDao.deleteForChannel`). Naziv koji se poklapa tek bez reči „Channel“ sada dobija i kanal iste zemlje kao vodič, iako je tačno poklapanje već otišlo drugoj zemlji („STAR Channel“ iz HR vodiča: MK| STAR CHANNEL i HR| STAR). Razlog: HR| STAR je dobijao raspored srpskog Star-a sa provajdera (sat vremena kasnije). Provereno na boxu .115: HR| STAR ima Škorpion 01:40–02:35, broj HR kanala sa vodičem ostao 63.
- **Roditeljska kontrola (0.5.7):** `data/parental/ParentalControl.kt` – PIN od 4 cifre za celu aplikaciju (SharedPreferences `parental`, samo SHA-256 sa solju, nije u rezervnoj kopiji; 5 pogrešnih = 30 s pauze; zaboravljen PIN = brisanje podataka aplikacije) i zaključane kategorije po nalogu (tabela `locked_categories`, Room v6, AutoMigration 5→6; ključevi kao kod skrivenih: id uživo kategorije ili `MOVIE:`/`SERIES:` ključ). Jedan tačan PIN otključava sve do `MainActivity.onStop` (`relock`). Dok je zaključano: kanali zaključanih kategorija izbačeni iz indeksa (`ChannelRepository.buildIndex`: Svi, Omiljeni, kategorije, pretraga), kategorija se vidi sa 🔒 i OK na njoj traži PIN (`ChannelsScreen`, `VodBrowseScreen`); u TV vodiču se ne nudi; VOD „Nastavi gledanje“/„Moja lista“ filtrirani preko `vod.allItems`. `PlaybackController.play` za zaključan kanal traži PIN (`askPin = false` za automatske nastavke: tiho preskače); globalni dijalog `ParentalPinPrompt` (`ui/components/PinDialog.kt`, tastatura na ekranu + cifre sa daljinskog) u `AppNavHost`; više zahteva dok je dijalog otvoren čeka isti PIN; Otkaži zatvara plejer (`pinCancelled`). Zaključan poslednji kanal se ne otvara pri pokretanju. Film pušten posle unosa PIN-a traži PIN pri povratku iz pozadine. Podešavanja → Roditeljska kontrola (postavi/promeni/isključi PIN, „Zaključaj kategorije za odrasle“ po `ParentalControl.ADULT`, lista TV/Filmovi/Serije); sekcije Roditeljska kontrola i Rezervna kopija iza PIN-a; rezervna kopija čuva `lockedCategories` (null u starim kopijama = ne dira). Provereno na boxu .115: postavljanje PIN-a (i nepoklapanje), zaključavanje kategorija, PIN posle Home+povratak, pogrešan/tačan PIN, unos broja zaključanog kanala, hladan start sa zaključanim poslednjim kanalom. VOD zaključavanje nije provereno na boxu. Na boxu .115 ostao PIN 1234; box već ima release build 0.5.7 (versionCode 21), pa se samo-ažuriranje na njemu proverava tek sa 0.5.8.
- **Nova podešavanja (0.5.7):** dve kolone umesto pločica: meni sekcija levo (`NavPane`, na dnu logo, „TIM-OK Digital“ i verzija), sadržaj fokusirane sekcije desno (prati fokus menija, ništa se ne otvara). Desno ulazi u sekciju, Levo (`focusProperties.onExit`) i Back vraćaju na stavku menija te sekcije, Back iz menija izlazi. Komponente u `ui/settings/SettingsComponents.kt`: `SettingsGroup` (naslov + kartica), `GroupDivider`, `SwitchRow` (prekidač), `ValueRow` (vrednost + „›“, `danger` crveno), `ChipsRow`, `SettingRow` (samostalna kartica za liste kategorija); opis (hint) se vidi samo na fokusiranom redu. `TvButton(style = ButtonStyle.Primary/Neutral/Danger)`. `NavHold`: dok red koji nestaje ima fokus (Unesi PIN, Postavi PIN, Isključi), prozor vraća fokus na prvu stavku menija, pa se sekcija tada ne menja. Roditeljska kontrola i Rezervna kopija više ne traže PIN sami pri prolasku menijem, već red „Unesi PIN“. Provereno na boxu .115 (sve sekcije, otključavanje, Levo/Back).
- **0.5.8:** `SettingRow` (liste kategorija, zaključane kategorije, ugrađeni vodiči) crta karticu na modifikatoru, ispod sloja fokusa `TvClickable`; u 0.5.7 je kartica bila u sadržaju i prekrivala pozadinu i okvir fokusa, pa se izabrana kategorija nije videla. Provereno na boxu .125.
- **0.5.9:** ekran za prijavu ima desno karticu „Podrška na Telegramu“ sa istim QR kodom kao „O aplikaciji“ (`SupportCard` u `ui/login/LoginScreen.kt`, tekst `login_support_hint`), bez fokusa; samo pri prvoj prijavi, ne na „+ Dodaj nalog“.
- **Amlogic „RemoteIME“ (box UCA-BI60R, .117/.125):** fabrička tastatura slova šalje kao `commitText`, a cifre iz „?123“ kao pritisak tastera; slova posle nekog vremena (posle cifara/preklapanja rasporeda) više ne stižu ni u jedan program (provereno i sa običnim Android `EditText` i u Firefox-u), a cifre da. Greška tastature, ne aplikacije; zaobilaženje: restart boxa ili druga tastatura (Gboard/LeanKey). Testiranje tastature sa računara: `adb shell input keyevent` ne oponaša daljinski za ovu tastaturu; pravi daljinski je `sendevent /dev/input/event1 1 <kod> 1/0` (aml_keypad: 353 OK, 103/108/105/106 strelice, 158 Back).
- **Daljinsko podešavanje (0.6.0):** Cloudflare Worker-i u `cloudflare/`. Worker `timok-api` je javni API za TV-ove (`register`, `poll`, `ack`, `log`; adresa samo u `local.properties`, `timok.remoteUrl`). Worker `timok-remote` (putanja `/admin`) je admin stranica, cela iza Access-a, pravilo „Samo ja“. Worker sam proverava Access JWT preko varijabli `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD`; bez njih vraća 500. Oba koriste KV `DEVICES` → `TIMOK_DEVICES` (`dev:<id>` sa metapodacima za spisak, `code:<KOD>`, `cmd:<sha256(tajna)>` sa TTL 24 h). Polling samo čita, jer besplatni KV ima ~1000 upisa dnevno. Kod se postavlja lepljenjem u Cloudflare editor + Deploy. Aplikacija (`data/remotesetup/`, samo sideload, `timok.remoteUrl` u `local.properties` → `BuildConfig.REMOTE_URL`):
  - `DeviceKeys` drži RSA-2048 u Keystore-u (rezerva: softverski ključ), RSA-OAEP SHA-1 + AES-GCM; admin stranica šifruje u pregledaču, Cloudflare vidi samo šifrovano.
  - `RemoteSetup` se prijavljuje (kod od 6 znakova, prikazuje se kao `K7M-42P`) i proverava komande: na 30 s na ekranu za prijavu ili bez naloga (posle 20 min na 3 min), inače na 15 min, samo dok je aplikacija u prvom planu (`MainViewModel.onForeground/onBackground`).
  - Komande `set_account` (`PlaylistRepository.signIn` + naziv) i `change_server` (aktivni nalog). Posle toga `onAccountChanged` i `RemoteSetupNotice`.
  - Kod uređaja na kartici sa Telegram QR kodom na prijavi (i na „+ Dodaj nalog“). Podešavanja → Nalog → „Podešavanje sa daljine“ (prekidač, podrazumevano uključen, i kod).
  - TV uvek šalje server, korisničko ime i naziv svakog naloga, uz oznaku aktivnog; nikad lozinku. Šalje ih pri prijavi uređaja, odmah posle promene naloga (heš liste u prefs) i dnevno. Kad je prekidač isključen ne šalje ništa, a Worker briše ranije poslato. Admin: kolona „Aktivni nalog“, pretraga, nalozi u detaljima, adresa servera unapred upisana u forme. Podaci su na Cloudflare-u nešifrovani (HTTPS), po izboru korisnika.
  - **Proširenje (isto 0.6.0):** `cmd:` je sada red do 10 komandi (`{items:[...]}`); potvrda šalje listu rezultata (`results`, uz `note`), zapis uređaja čuva poslednjih 10. Šifrovane ostaju `set_account`/`change_server`; ostale idu otvoreno u `data`: `switch_account`, `rename_account`, `remove_account` (nalog po serveru+korisniku; poslednji nalog se ne uklanja, `last_account`), `settings`, `refresh`, `check_update` (`UpdateManager.checkForRemote`, ponuda se prikaže na TV-u), `send_log`. Podešavanja (`data/remotesetup/RemoteSettings.kt`, ista lista kao `SETTINGS` u admin Worker-u): sigurni DNS, kompatibilni prikaz, video do rezolucije ekrana, dekoder posle standby-a, automatsko pokretanje, dekoder, bafer, margina, veličina prikaza, jezik (rebuild aktivnosti preko `MainViewModel.recreate`), link vodiča (šalje se kroz `ErrorLog.sanitize`, maskiran link se ne prihvata nazad) i ugrađeni vodiči; prvo se provere sve vrednosti pa se tek onda primene. TV uz podešavanja šalje i opis uređaja (Android, čip, ekran, heap, broj stavki u dnevniku). Dnevnik grešaka: na zahtev ili sam pri prvom pokretanju posle pada (jednom po padu), `log:<id>` 7 dana, oznaka „pad“ u spisku. `poll?device=<id>` vraća 410 za uređaj obrisan na admin stranici, pa TV odmah dobija novi kod. Posle primljene komande TV 10 min proverava na 30 s. PIN/roditeljska kontrola namerno nisu na daljinu.
  - Provereno 2026-12-12 na Hisense-u (V57-N98): prijava uređaja i „Promeni server“ preko admin stranice, rezultat „uspelo“.
  - **Admin stranica, izgled (posle 0.6.0, samo Worker):** responsive (spisak je tabela na računaru, kartice na telefonu), uređaj se otvara preko celog ekrana sa „nazad“ (`#KOD` u adresi), nalozi kao kartice, prekidači u Podešavanjima, poruke na dnu ekrana, tačka za status (zeleno < 20 min, žuto danas). Logo iz aplikacije i ikonice za početni ekran (manifest, `apple-touch-icon`) su base64 PNG u `ASSETS` na kraju `cloudflare/admin/worker.js` (napravljeni iz `res/drawable-nodpi/logo.png`). Access prijava: Cloudflare nalog ili kod na mejl (One-time PIN, dodat 2026-12-12 za telefon). Favicon i ikonica za početni ekran su ugrađeni u stranicu kao data: URI (Access na zahteve bez kolačića vraća preusmeravanje na prijavu, pa iOS „Dodaj na početni ekran“ nije dobijao ikonicu; deploy 2026-12-13, na telefonu nije provereno). **Beleška po uređaju** (2026-12-13): samo za admina, ključ `note:<id>` u KV (tekst i u metadata, do 200 znakova; ne u `dev:` jer ga API Worker prepisuje), red „Beleška“ na stranici uređaja, prikaz ispod uređaja u spisku i u pretrazi, briše se sa uređajem; ne ide na TV.
  - Provereno 2026-12-12 na Hisense-u: podešavanja i opis uređaja stižu, `send_log`, `check_update` („nema nove verzije“) i `settings` (automatsko pokretanje isključeno pa vraćeno) uspeli; druga komanda preuzeta za ~10 s (brzi režim). Nije provereno na uređaju: prebacivanje/preimenovanje/uklanjanje naloga, osvežavanje, promena jezika, dnevnik posle pada.
- **0.6.1: neutralan User-Agent.** Na Hisense-u (sada 192.168.1.103) svaki stream je dobijao HTTP 401 („Server je odbio pristup“), a VLC i TiviMate su na istom TV-u radili. Server odbija tačno `TIMOK-Player/0.6.0` (proba 2026-12-13: `TIMOK-Player/0.5.9`, `TIMOK-Player`, VLC, okhttp, ExoPlayer, Mozilla prolaze sa 302). User-Agent je sada `VLC/3.0.20 LibVLC/3.0.20`; provereno na Hisense-u (release ključ, isti versionCode 24, `adb install -r`): N1 HD se pušta.
- **0.6.2: poruka sa admin stranice.** Kartica „Poruka“ na stranici uređaja (tekst do 500 znakova, šabloni „Ističe za 3 dana / sutra / Istekla“ sa Telegram linkom) šalje otvorenu komandu `message` (`data.text`). Red komandi sa porukom čuva se 7 dana umesto 24 h (`queueTtl` u admin Worker-u, isto pravilo u `ack` API Worker-a). Dugme je zaključano za TV sa verzijom ispod 0.6.2 (`supportsMessages`). Aplikacija: `RemoteSetup.message` (čuva se u prefs, pa se posle restarta pojavi ponovo dok se ne zatvori), `ui/SupportMessage.kt` iznad svih ekrana i preko plejera, „Poruka od TIM-OK Digital“, ne zatvara se sama; nova poruka zamenjuje staru; rezultat za admin `message_shown` („poruka je prikazana na TV-u“) šalje se kad stigne, ne kad je korisnik zatvori. Provereno 2026-12-20 na boxu UCA-BI60R 192.168.1.100 (SBB-GWR): stigla posle pokretanja aplikacije, vratila se posle force-stop, OK zatvara, kanal radi iza nje.
- **0.6.3: `.ts` umesto HLS-a, zatvaranje veza, pad na Sigurnom DNS-u.** Prijava sa Hisense-a: posle promene kanala 3–5 TCP veza ka serveru i HTTP 403, plus `NetworkOnMainThreadException`. (1) Pad: prekidač „Sigurni DNS“ (i isto podešavanje sa daljine) je zvao `okHttp.connectionPool.evictAll()` na glavnoj niti (zatvaranje TLS soketa piše u mrežu); sada na IO niti. Retrace preko `mappings/mapping-0.6.2.txt.gz`. (2) Plejer ima sopstveni `OkHttpClient` (`LivePlayer.streamClient`: isti DNS/UA, svoj `ConnectionPool` sa 1 slobodnom vezom i `Dispatcher`); pri svakoj promeni/ponovnom pokušaju se `cancelAll()` + `evictAll()` rade na pozadinskoj niti (`closeStreamConnections`), pa tek onda `prepare` (`openCurrent`, `generation` odbacuje zastarele). Probe zahtev samo kad plejer odustane. Izmereno: 1–2 veze, pad odmah. (3) 403 nije bio od veza: server drži HLS sesiju „aktivnom“ posle gledanja i na ~svako treće brzo prebacivanje odbija `.m3u8` (odgovor posle ~4 s, prazno telo); isti kanal posle 10–30 s radi. Sa `.ts` (sesija se završava zatvaranjem veze; TiviMate tako radi) 9/9 prebacivanja na 10 s bez 403. Zato `PlaybackController.playUnlocked` prvo `.ts`, `LivePlayer.tryFormatFallback` posle 2 neuspeha (`MAX_URL_FAILURES`) prelazi na `.m3u8`; kad se to desi na 2 kanala (`HLS_FIRST_AFTER`), za taj nalog do kraja pokretanja `.m3u8` ide prvi. 403: jedan ponovni pokušaj posle 10 s, drugi 403 → drugi format, pa tek onda „Server je odbio pristup“. `preferredFormat` (spoljni plejer) uvek `.ts`; polje `streamFormat` ostaje samo zbog rezervnih kopija. Provereno na Hisense-u (i prelazak na `.m3u8` sa namerno pokvarenim `.ts` linkom).
- **Zaglavlje liste kanala/filmova/serija:** broj sa oznakom („50 kanala“, plurals) pa razdvojnik i veći, svetliji sat (`Clock(large = true)`).
- **0.5.3:** `TvTextField` stavlja kursor na kraj teksta pri otvaranju (TV tastature ne pomeraju kursor; sa kursorom na početku promena adrese servera nije bila moguća), a polja adrese servera i linka vodiča (`commitOnLeave`) čuvaju promenu i kada se napuste strelicom.
- **TV vodič – mreža** (`ui/guide/`, posle 0.5.1, 0.5.2): kanali × vreme za jednu grupu (Omiljeni, Svi kanali, kategorije; „Poslednje gledano“ se ne nudi), prozor od 2 h, linija trenutnog vremena, detalji fokusirane emisije gore. Fokus se vodi ručno (red + vremenski kursor) na jednom fokusiranom korenu, bez Compose fokusa po blokovima; programi se učitavaju samo za ±25 kanala oko fokusa (`ProgramDao.forChannels`). Tasteri: gore/dole kanali, levo/desno emisije (3 h unazad, ~4 dana unapred), CH± stranica, MENU ili gore sa prvog reda = izbor grupe (levo/desno menja grupu), OK = trenutna pusti kanal / prošla iz arhive (`ui/program/CatchupFinder.kt`, deljeno sa programom kanala) / buduća otvara program kanala, GUIDE ili Back zatvara. Otvara se ikonom „TV vodič“ u levom meniju i tasterom GUIDE (u plejeru i na ekranima menija, `Routes.GUIDE_KEY`); zeleni taster u plejeru i dalje otvara program jednog kanala. Provereno na boxu.
- **Program kanala** (`ui/program/`): ceo sačuvani program jednog kanala (3 h unazad, ~3 dana unapred) po danima, fokus na trenutnoj emisiji („Sada“ + napredak), fokusirana emisija prikazuje ceo opis, OK pušta kanal. Otvara se tasterom GUIDE u plejeru, stavkom „Program kanala“ u meniju opcija i strelicom desno na kanalu u listi. Provereno na boxu preko GUIDE; mreža (vodič kanali × vreme) još nije urađena.
- **Rezervna kopija** (Podešavanja → Rezervna kopija, `data/backup/`): JSON fajl preko sistemskog izbora fajlova (SAF) sa favoritima (redosled + naziv), sakrivenim kategorijama, Mojom listom, nastavi gledanje i podešavanjima; bez korisničkog imena i lozinke. Vraćanje traži kanal po ID-ju pa po nazivu. Izvoz proveren na boxu.
- **Samo-ažuriranje** (sideload, `data/update/UpdateManager.kt`, `ui/update/`): vidi „Objava nove verzije“. `REQUEST_INSTALL_PACKAGES` i FileProvider samo u `src/sideload/AndroidManifest.xml`.
- **Catch-up:** ekran arhive za kanale sa `tv_archive`. Kod trenutnog provajdera timeshift URL-ovi vraćaju 404, i u drugim plejerima.
- **Pretraga:** kanali, filmovi i serije u tri kartice sa brojem rezultata; vraćanje fokusa posle Back.
- **Interfejs:** jezici srpski, engleski, nemački, slovački; veličina prikaza 70–100%; automatsko pokretanje; ekran „O aplikaciji“ (verzija iz `BuildConfig`, napomena da je aplikacija samo plejer, Telegram QR `t.me/TimOKDigital`, FFmpeg/LGPL napomena, licence iza dugmeta, tekstovi u `assets/licenses/`).
- **Brzina:** R8 + shrink, baseline profil (`app/src/main/baseline-prof.txt`), streaming JSON za velike VOD liste, logoi dekodirani na veličinu prikaza.

### Odlučeno da se NE radi

- **TMDB / „trending“:** bez TMDB-a i API ključeva; „Trending“ kategorija se ne dodaje.
- **Sortiranje po gledanosti:** Xtream ne daje te podatke, pa ne postoji.
- **GPL biblioteke:** ne koriste se (npr. Jellyfin FFmpeg dekoder); pre bilo koje nove biblioteke sa GPL-om pitati.
- **Kontakt e-mail i politika privatnosti na „O aplikaciji“:** izbačeni, kontakt je samo Telegram.
- **libVLC:** nije u projektu; za problematične streamove postoji spoljni plejer.
- **Logovanje `player_api` odgovora:** nikada, sadrže korisničko ime i lozinku.

### Sledeće na redu

1. **TCL TV (192.168.0.15, Realtek RTD284x, Android 9, ekran 1280×720 samo 60 Hz):** slika je trzala jer je bio uključen „Kompatibilni prikaz videa“ (TextureView): prozor aplikacije se crtao za svaku sličicu videa, glavna nit ~51%, 13,7% zakasnelih sličica. 2026-12-05 isključeno: SurfaceView, prozor aplikacije ne crta ništa dok ide samo video (0 sličica za 20 s). SurfaceFlinger i dalje sastavlja video grafičkim procesorom (`Client`), video sloj Realteka se ne koristi. Glavna nit i dalje ~22% bez crtanja, uzrok nije nađen (release build, bez profilisanja). Čeka se povratna informacija: da li je slika sada glatka i da li se vraćaju tragovi menija. Ako se vrate, popravku tražiti uz SurfaceView (npr. ponovo iscrtati ceo prozor kad se meni/info traka zatvore), a TextureView ne uključivati automatski na tom modelu.
2. **Faza 2 je urađena** (0.5.6). Samo-ažuriranje 0.5.7 → 0.5.8 preko GitHub-a provereno na boxu .117 (2026-12-02, instalirao sistemski instaler).
3. **Test box** (sada 192.168.0.116) je na release verziji i ažurira se preko GitHub-a; ceo tok ažuriranja proveren sa 0.5.1.
4. **Sitno:** datum na info traci se piše ćirilicom („нед 22. нов“) kada je jezik sistema srpski na ćirilici, iako je aplikacija na latinici; spoljni plejer za pojedinačnu epizodu (dugo OK).
5. **Faza 3 (opciono):** M3U izvor, pauza uživo (timeshift). PIN/roditeljska kontrola urađena (0.5.7).
6. **0.6.3** pripremljena 2026-12-20 (APK, `update.json`, release notes na 4 jezika); objava na GitHub-u iz korisnikovog terminala. Hisense ima build 0.6.3 koda sa versionCode 26 (adb), pa će ponuditi ažuriranje na 27.
7. **Daljinsko podešavanje, dalje (ne radi se dok korisnik ne kaže):** korak 3, prijava sa telefona preko QR koda uređaja; `server-moves.json` je odbačen jer „Promeni server“ pokriva istu potrebu.
