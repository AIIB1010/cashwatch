// נטען לפני הציור הראשון, כדי שהמסך לא יהבהב בצבעים הלא נכונים
try {
  const theme = localStorage.getItem('theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch { /* אחסון חסום: נשארים עם מצב המערכת */ }
