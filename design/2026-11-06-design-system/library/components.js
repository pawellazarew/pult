const themeButtons = [...document.querySelectorAll('[data-set-theme]')]
const swatches = [...document.querySelectorAll('[data-token]')]

function setTheme(theme) {
  document.body.dataset.theme = theme
  const palette = getComputedStyle(document.body)

  for (const button of themeButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.setTheme === theme))
  }
  for (const swatch of swatches) {
    const color = palette.getPropertyValue('--' + swatch.dataset.token).trim()
    swatch.style.setProperty('--swatch', color)
    swatch.querySelector('code').textContent = color
  }
}

for (const button of themeButtons) {
  button.addEventListener('click', () => setTheme(button.dataset.setTheme))
}
setTheme(matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')

const composer = document.querySelector('.composer')
const scenario = document.querySelector('#scenario')
const message = document.querySelector('#message')
const send = document.querySelector('#send')
const sendFeedback = document.querySelector('#send-feedback')

scenario.addEventListener('change', () => {
  send.textContent = scenario.value === 'busy' ? 'В очередь' : 'Отправить'
  sendFeedback.textContent = ''
})
message.addEventListener('input', () => {
  send.disabled = !message.value.trim()
  sendFeedback.textContent = ''
})
composer.addEventListener('submit', (event) => {
  event.preventDefault()
  if (send.disabled) return
  sendFeedback.textContent = scenario.value === 'busy'
    ? 'Демо · сообщение добавлено в очередь.'
    : 'Демо · сообщение отправлено.'
  message.value = ''
  send.disabled = true
})

const decisionFeedback = document.querySelector('#decision-feedback')
for (const button of document.querySelectorAll('[data-decision]')) {
  button.addEventListener('click', () => {
    decisionFeedback.textContent = 'Демо · ' + button.dataset.decision + '.'
  })
}
