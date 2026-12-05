<script setup lang="ts">
import NavBar from "../components/NavBar.vue";
</script>

<template>
  <a class="skip-link" href="#faq-content">跳至常見問題</a>
  <NavBar current="faq" />
  <main id="faq-content" class="container faq-page">
    <header class="faq-header">
      <p class="eyebrow">FAQ</p>
      <h1>常見問題</h1>
      <p>了解服務的用途與查核結果的意義。點選問題即可展開或收合答案。</p>
    </header>

    <div class="faq-list">
      <details class="faq-item" name="faq">
        <summary>
          <span class="faq-question">
            Q1：既然「Cofacts 真的假的」已經有 API，為什麼需要下游另建一個 API？
          </span>
          <span class="faq-toggle" aria-hidden="true">+</span>
        </summary>
        <div class="faq-answer">
          <p>
            上游 API 相對比較複雜，傳回的主要是原始查核資料。本 API
            的特色是便利性，使用者傳入待查核文字和網址（可選），除了相關查核原始資料外，可以直接取得：
          </p>
          <p>
            <strong>支持度（0～1）</strong
            >：表示證據支持主張的程度。它不是主張為真的機率；無證據時的 0.5 表示無法判定。
          </p>
          <p>
            <strong>信心（0～1）</strong
            >：表示判斷所依據的證據是否充分、可靠且一致。應與支持度一起閱讀。
          </p>
          <p>
            當然歡迎大家直接串接「Cofacts 真的假的」的 API，可閱讀
            <a href="https://api.cofacts.tw/" target="_blank" rel="noopener noreferrer"
              >Cofacts 上游 API 說明文件</a
            >。
          </p>
        </div>
      </details>

      <details class="faq-item" name="faq">
        <summary>
          <span class="faq-question">Q2：如果查無相關證據會如何處理？</span>
          <span class="faq-toggle" aria-hidden="true">+</span>
        </summary>
        <div class="faq-answer">
          <p>
            查無可用證據時，結果是依模型的常識推估，信心最高為 0.5；請看
            <code>feedback</code> 了解判斷依據。<code>verdict</code> 為
            <code>insufficient_evidence</code> 才表示證據不足、無法判定。
          </p>
        </div>
      </details>
    </div>
  </main>
</template>
