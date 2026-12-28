/** The head that the app writes into a summary, and the text without it. For display only: the file stays as it is. */
(function initSummaryHeaderHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.summaryHeaderHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSummaryHeaderHelpers() {
  const PROFILES = ['concise', 'balanced', 'detailed', 'action-items'];
  const TAGS = ['meeting', 'appointment', 'call', 'interview', 'lecture', 'podcast', 'video', 'voice-note', 'brainstorm', 'music', 'other'];
  // The words of `backend/summaries/language_label_data.py`: title, tag, format, profile, model and time of creation, then
  // the profiles and the tags. A test compares the two files.
  const HEADER_WORDS = Object.freeze({
    ar: [
      'ملخص | الوسم | التنسيق | النمط | النموذج | تاريخ الإنشاء',
      'موجز | متوازن | مفصّل | المهام',
      'اجتماع | موعد | مكالمة هاتفية / دعم | مقابلة | محاضرة / دراسة | بودكاست | فيديو | ملاحظة صوتية | عصف ذهني | موسيقى | أخرى',
    ],
    bg: [
      'Резюме | Етикет | Формат | Профил | Модел | Създадено',
      'Кратко | Балансирано | Подробно | Задачи',
      'Среща | Уговорен час | Телефонен разговор / Поддръжка | Интервю | Лекция / Учене | Подкаст | Видео | Гласова бележка | Мозъчна атака | Музика | Друго',
    ],
    yue: [
      '摘要 | 標籤 | 格式 | 模式 | 模型 | 產生時間',
      '簡潔 | 均衡 | 詳細 | 待辦事項',
      '會議 | 預約 | 電話 / 客服通話 | 訪問 / 面試 | 課堂 / 學習 | Podcast | 影片 | 語音備忘 | 腦震盪 | 音樂 | 其他',
    ],
    zh: [
      '摘要 | 标签 | 格式 | 模式 | 模型 | 生成时间',
      '简洁 | 均衡 | 详细 | 待办事项',
      '会议 | 预约 / 会诊 | 电话 / 客服通话 | 访谈 / 面试 | 课程 / 学习 | 播客 | 视频 | 语音备忘 | 头脑风暴 | 音乐 | 其他',
    ],
    'zh-Hant': [
      '摘要 | 標籤 | 格式 | 模式 | 模型 | 產生時間',
      '簡潔 | 均衡 | 詳細 | 待辦事項',
      '會議 | 預約 / 會診 | 電話 / 客服通話 | 訪談 / 面試 | 課程 / 學習 | 播客 | 影片 | 語音備忘 | 腦力激盪 | 音樂 | 其他',
    ],
    hr: [
      'Sažetak | Oznaka | Format | Profil | Model | Izrađeno',
      'Kratko | Uravnoteženo | Detaljno | Zadaci',
      'Sastanak | Termin | Telefonski poziv / Podrška | Intervju | Predavanje / Učenje | Podcast | Video | Glasovna bilješka | Oluja ideja | Glazba | Ostalo',
    ],
    cs: [
      'Shrnutí | Štítek | Formát | Profil | Model | Vytvořeno',
      'Stručné | Vyvážené | Podrobné | Úkoly',
      'Schůzka | Objednaný termín | Telefonát / Podpora | Rozhovor | Přednáška / Studium | Podcast | Video | Hlasová poznámka | Brainstorming | Hudba | Ostatní',
    ],
    da: [
      'Resumé | Mærke | Format | Profil | Model | Oprettet',
      'Kort | Afbalanceret | Detaljeret | Opgaver',
      'Møde | Aftale | Telefonopkald / Support | Interview | Forelæsning / Studie | Podcast | Video | Talenote | Brainstorm | Musik | Andet',
    ],
    nl: [
      'Samenvatting | Label | Indeling | Profiel | Model | Gemaakt',
      'Beknopt | Gebalanceerd | Uitgebreid | Actiepunten',
      'Vergadering | Afspraak | Telefoongesprek / Support | Interview | College / Studie | Podcast | Video | Spraaknotitie | Brainstorm | Muziek | Overig',
    ],
    en: [
      'Summary | Tag | Format | Profile | Model | Generated',
      'Concise | Balanced | Detailed | Action items',
      'Meeting | Appointment | Phone / Support Call | Interview | Lecture / Study | Podcast | Video | Voice Note | Brainstorm | Music | Other',
    ],
    et: [
      'Kokkuvõte | Silt | Vorming | Profiil | Mudel | Loodud',
      'Lühike | Tasakaalus | Üksikasjalik | Ülesanded',
      'Koosolek | Kohtumine | Telefonikõne / Klienditugi | Intervjuu | Loeng / Õppimine | Taskuhääling | Video | Häälmärkus | Ajurünnak | Muusika | Muu',
    ],
    fil: [
      'Buod | Tag | Format | Profile | Modelo | Ginawa noong',
      'Maikli | Balanse | Detalyado | Mga gagawin',
      'Pulong | Appointment | Tawag sa telepono / Suporta | Panayam | Lektura / Pag-aaral | Podcast | Video | Voice note | Brainstorming | Musika | Iba pa',
    ],
    fi: [
      'Yhteenveto | Tunniste | Muoto | Profiili | Malli | Luotu',
      'Tiivis | Tasapainoinen | Yksityiskohtainen | Tehtävät',
      'Kokous | Tapaaminen | Puhelu / Tuki | Haastattelu | Luento / Opiskelu | Podcast | Video | Äänimuistio | Ideointi | Musiikki | Muu',
    ],
    fr: [
      'Résumé | Étiquette | Format | Profil | Modèle | Généré',
      'Concis | Équilibré | Détaillé | Actions',
      'Réunion | Rendez-vous | Appel / Assistance | Entretien | Cours / Étude | Podcast | Vidéo | Mémo vocal | Brainstorming | Musique | Autre',
    ],
    de: [
      'Zusammenfassung | Kategorie | Format | Profil | Modell | Erstellt',
      'Kurz | Ausgewogen | Ausführlich | Aufgaben',
      'Besprechung | Termin | Anruf / Support | Interview | Vorlesung / Lernen | Podcast | Video | Sprachnotiz | Brainstorming | Musik | Sonstiges',
    ],
    el: [
      'Περίληψη | Ετικέτα | Μορφή | Προφίλ | Μοντέλο | Δημιουργήθηκε',
      'Σύντομη | Ισορροπημένη | Αναλυτική | Εργασίες',
      'Σύσκεψη | Ραντεβού | Τηλεφώνημα / Υποστήριξη | Συνέντευξη | Διάλεξη / Μελέτη | Podcast | Βίντεο | Φωνητική σημείωση | Καταιγισμός ιδεών | Μουσική | Άλλο',
    ],
    hi: [
      'सारांश | टैग | प्रारूप | प्रोफ़ाइल | मॉडल | तैयार किया गया',
      'संक्षिप्त | संतुलित | विस्तृत | कार्य',
      'मीटिंग | अपॉइंटमेंट | फ़ोन / सहायता कॉल | साक्षात्कार | व्याख्यान / अध्ययन | पॉडकास्ट | वीडियो | वॉइस नोट | विचार-मंथन | संगीत | अन्य',
    ],
    hu: [
      'Összefoglaló | Címke | Formátum | Profil | Modell | Létrehozva',
      'Tömör | Kiegyensúlyozott | Részletes | Teendők',
      'Megbeszélés | Időpont | Telefonhívás / Ügyfélszolgálat | Interjú | Előadás / Tanulás | Podcast | Videó | Hangjegyzet | Ötletelés | Zene | Egyéb',
    ],
    id: [
      'Ringkasan | Tag | Format | Profil | Model | Dibuat',
      'Ringkas | Seimbang | Terperinci | Tugas',
      'Rapat | Janji temu | Panggilan telepon / Dukungan | Wawancara | Kuliah / Belajar | Podcast | Video | Catatan suara | Curah pendapat | Musik | Lainnya',
    ],
    it: [
      'Riepilogo | Etichetta | Formato | Profilo | Modello | Generato',
      'Conciso | Equilibrato | Dettagliato | Attività',
      'Riunione | Appuntamento | Chiamata / Assistenza | Intervista | Lezione / Studio | Podcast | Video | Nota vocale | Brainstorming | Musica | Altro',
    ],
    ja: [
      '要約 | タグ | フォーマット | 形式 | モデル | 生成日時',
      '簡潔 | 標準 | 詳細 | 作業項目',
      '会議 | 予約・面談 | 電話・サポート通話 | インタビュー・面接 | 講義・学習 | ポッドキャスト | 動画 | ボイスメモ | ブレスト | 音楽 | その他',
    ],
    ko: [
      '요약 | 태그 | 형식 | 프로필 | 모델 | 생성 시각',
      '간결 | 균형 | 상세 | 작업 항목',
      '회의 | 예약 / 상담 | 전화 / 지원 통화 | 인터뷰 / 면접 | 강의 / 학습 | 팟캐스트 | 동영상 | 음성 메모 | 브레인스토밍 | 음악 | 기타',
    ],
    lv: [
      'Kopsavilkums | Birka | Formāts | Profils | Modelis | Izveidots',
      'Īss | Līdzsvarots | Detalizēts | Uzdevumi',
      'Sapulce | Pieraksts | Tālruņa zvans / Atbalsts | Intervija | Lekcija / Mācības | Podkāsts | Video | Balss piezīme | Ideju vētra | Mūzika | Cits',
    ],
    lt: [
      'Santrauka | Žyma | Formatas | Profilis | Modelis | Sukurta',
      'Glausta | Subalansuota | Išsami | Užduotys',
      'Susitikimas | Vizitas | Telefono skambutis / Pagalba | Interviu | Paskaita / Mokymasis | Tinklalaidė | Vaizdo įrašas | Balso pastaba | Idėjų generavimas | Muzika | Kita',
    ],
    mk: [
      'Резиме | Ознака | Формат | Профил | Модел | Создадено',
      'Кратко | Избалансирано | Детално | Задачи',
      'Состанок | Закажан термин | Телефонски повик / Поддршка | Интервју | Предавање / Учење | Подкаст | Видео | Гласовна белешка | Бура на идеи | Музика | Друго',
    ],
    ms: [
      'Ringkasan | Tag | Format | Profil | Model | Dibuat',
      'Ringkas | Seimbang | Terperinci | Tugasan',
      'Mesyuarat | Janji temu | Panggilan telefon / Sokongan | Temu bual | Kuliah / Pembelajaran | Podcast | Video | Nota suara | Sumbang saran | Muzik | Lain-lain',
    ],
    mt: [
      'Sommarju | Tikketta | Format | Profil | Mudell | Maħluq',
      'Fil-qosor | Bilanċjat | Dettaljat | Kompiti',
      'Laqgħa | Appuntament | Telefonata / Appoġġ | Intervista | Lezzjoni / Studju | Podcast | Vidjo | Nota bil-vuċi | Ġbir ta\' ideat | Mużika | Oħrajn',
    ],
    pa: [
      'ਸਾਰ | ਟੈਗ | ਫਾਰਮੈਟ | ਪ੍ਰੋਫਾਈਲ | ਮਾਡਲ | ਤਿਆਰ ਕੀਤਾ',
      'ਸੰਖੇਪ | ਸੰਤੁਲਿਤ | ਵਿਸਥਾਰਪੂਰਵਕ | ਕੰਮ',
      'ਮੀਟਿੰਗ | ਮੁਲਾਕਾਤ | ਫ਼ੋਨ / ਸਹਾਇਤਾ ਕਾਲ | ਇੰਟਰਵਿਊ | ਲੈਕਚਰ / ਅਧਿਐਨ | ਪੌਡਕਾਸਟ | ਵੀਡੀਓ | ਵੌਇਸ ਨੋਟ | ਵਿਚਾਰ-ਮੰਥਨ | ਸੰਗੀਤ | ਹੋਰ',
    ],
    'pa-Arab': [
      'خلاصہ | ٹیگ | فارمیٹ | پروفائل | ماڈل | تیار کیتا',
      'مختصر | متوازن | تفصیلی | کم',
      'میٹنگ | ملاقات | فون / سپورٹ کال | انٹرویو | لیکچر / مطالعہ | پوڈکاسٹ | ویڈیو | وائس نوٹ | غور و فکر | موسیقی | ہور',
    ],
    fa: [
      'خلاصه | برچسب | قالب | سبک | مدل | تاریخ ایجاد',
      'کوتاه | متعادل | مفصل | کارها',
      'جلسه | قرار ملاقات | تماس تلفنی / پشتیبانی | مصاحبه | درس / مطالعه | پادکست | ویدیو | یادداشت صوتی | ایده‌پردازی | موسیقی | سایر',
    ],
    pl: [
      'Podsumowanie | Etykieta | Format | Profil | Model | Utworzono',
      'Zwięzłe | Zrównoważone | Szczegółowe | Zadania',
      'Spotkanie | Wizyta | Rozmowa telefoniczna / Wsparcie | Wywiad | Wykład / Nauka | Podcast | Wideo | Notatka głosowa | Burza mózgów | Muzyka | Inne',
    ],
    pt: [
      'Resumo | Etiqueta | Formato | Perfil | Modelo | Gerado',
      'Conciso | Equilibrado | Detalhado | Tarefas',
      'Reunião | Consulta / Compromisso | Chamada / Suporte | Entrevista | Aula / Estudo | Podcast | Vídeo | Nota de voz | Brainstorm | Música | Outro',
    ],
    ro: [
      'Rezumat | Etichetă | Format | Profil | Model | Creat',
      'Concis | Echilibrat | Detaliat | Sarcini',
      'Întâlnire | Programare | Apel telefonic / Asistență | Interviu | Curs / Studiu | Podcast | Video | Notă vocală | Brainstorming | Muzică | Altele',
    ],
    ru: [
      'Краткое содержание | Метка | Формат | Профиль | Модель | Создано',
      'Кратко | Сбалансированно | Подробно | Задачи',
      'Встреча | Приём | Телефонный звонок / Поддержка | Интервью | Лекция / Учёба | Подкаст | Видео | Голосовая заметка | Мозговой штурм | Музыка | Другое',
    ],
    sk: [
      'Zhrnutie | Štítok | Formát | Profil | Model | Vytvorené',
      'Stručné | Vyvážené | Podrobné | Úlohy',
      'Stretnutie | Dohodnutý termín | Telefonát / Podpora | Rozhovor | Prednáška / Štúdium | Podcast | Video | Hlasová poznámka | Brainstorming | Hudba | Ostatné',
    ],
    sl: [
      'Povzetek | Oznaka | Oblika | Profil | Model | Ustvarjeno',
      'Kratko | Uravnoteženo | Podrobno | Naloge',
      'Sestanek | Termin | Telefonski klic / Podpora | Intervju | Predavanje / Učenje | Podkast | Video | Glasovna beležka | Zbiranje idej | Glasba | Drugo',
    ],
    es: [
      'Resumen | Etiqueta | Formato | Perfil | Modelo | Generado',
      'Conciso | Equilibrado | Detallado | Tareas',
      'Reunión | Cita | Llamada / Soporte | Entrevista | Clase / Estudio | Pódcast | Vídeo | Nota de voz | Lluvia de ideas | Música | Otro',
    ],
    sv: [
      'Sammanfattning | Tagg | Format | Profil | Modell | Skapad',
      'Kortfattad | Balanserad | Detaljerad | Uppgifter',
      'Möte | Bokad tid | Telefonsamtal / Support | Intervju | Föreläsning / Studier | Podd | Video | Röstanteckning | Brainstorming | Musik | Övrigt',
    ],
    th: [
      'สรุป | แท็ก | รูปแบบ | รูปแบบสรุป | โมเดล | สร้างเมื่อ',
      'กระชับ | สมดุล | ละเอียด | สิ่งที่ต้องทำ',
      'การประชุม | การนัดหมาย | โทรศัพท์ / ฝ่ายสนับสนุน | การสัมภาษณ์ | การบรรยาย / การเรียน | พอดแคสต์ | วิดีโอ | บันทึกเสียง | ระดมความคิด | ดนตรี | อื่น ๆ',
    ],
    tr: [
      'Özet | Etiket | Biçim | Profil | Model | Oluşturuldu',
      'Kısa | Dengeli | Ayrıntılı | Yapılacaklar',
      'Toplantı | Randevu | Telefon / Destek görüşmesi | Röportaj | Ders / Çalışma | Podcast | Video | Sesli not | Beyin fırtınası | Müzik | Diğer',
    ],
    uk: [
      'Підсумок | Мітка | Формат | Профіль | Модель | Створено',
      'Стисло | Збалансовано | Докладно | Завдання',
      'Зустріч | Прийом | Телефонний дзвінок / Підтримка | Інтерв\'ю | Лекція / Навчання | Подкаст | Відео | Голосова нотатка | Мозковий штурм | Музика | Інше',
    ],
    vi: [
      'Tóm tắt | Thẻ | Định dạng | Kiểu tóm tắt | Mô hình | Thời điểm tạo',
      'Ngắn gọn | Cân bằng | Chi tiết | Việc cần làm',
      'Cuộc họp | Cuộc hẹn | Cuộc gọi / Hỗ trợ | Phỏng vấn | Bài giảng / Học tập | Podcast | Video | Ghi chú thoại | Động não | Âm nhạc | Khác',
    ],
  });

  /** The lines that the app writes between the first paragraph and the rest, in the words of one language. */
  function buildFactLines([page, profiles, tags], stored) {
    const [title, tagLabel, formatLabel, profileLabel, modelLabel, madeLabel] = page.split(' | ');
    const nameTag = (slug) => tags.split(' | ')[TAGS.indexOf(slug)] || '';
    const { tag = '', template = '', modelProfile = '', model = '', generatedAt = '' } = stored;
    const lines = (profile) => [
      tag && `**${tagLabel}:** ${nameTag(tag)}`,
      template && template !== (tag || 'other') && `**${formatLabel}:** ${nameTag(template)}`,
      profile && `**${profileLabel}:** ${profile}`,
      model && `**${modelLabel}:** ${model}`,
      `**${madeLabel}:** ${generatedAt}`,
    ].filter(Boolean);
    // A summary without a stored language has its profile in the form of the setting.
    return { title: `# ${title}`, variants: [lines(profiles.split(' | ')[PROFILES.indexOf(modelProfile)] || modelProfile), lines(modelProfile)] };
  }

  /**
   * The summary without the title and the lines about tag, format, profile, model and time. They are left out only when
   * all of them stand there exactly as the app wrote them for the stored facts. Any other text comes back as it is.
   */
  function stripSummaryHeader(markdown, stored) {
    const text = String(markdown || '');
    if (!stored?.generatedAt) return text;
    const lines = text.split(/\r?\n/);
    for (const words of Object.values(HEADER_WORDS)) {
      const { title, variants } = buildFactLines(words, stored);
      if (lines[0] !== title || lines[1] !== '') continue;
      for (const facts of variants) {
        const block = ['---', '', ...facts];
        const end = (at) => at + block.length;
        const at = lines.findIndex((line, index) => index > 1 && lines[index - 1] === ''
          && block.every((expected, offset) => lines[index + offset] === expected) && !lines[end(index)]);
        if (at > 0) return [...lines.slice(2, at), ...lines.slice(end(at) + 1)].join('\n');
      }
    }
    return text;
  }

  return { stripSummaryHeader, HEADER_WORDS };
}));
